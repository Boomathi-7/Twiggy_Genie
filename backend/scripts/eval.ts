import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const baseUrl = process.env.TWIGGY_API_URL ?? "http://localhost:3000";

type Intent = {
  id: number;
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: Record<string, unknown>;
};

async function run() {
  const intents = JSON.parse(await readFile(path.resolve(__dirname, "../../dataset/twiggy_genie_v1/intents.json"), "utf8")) as Intent[];
  const results = [];
  let totalLatency = 0;
  let toolCalls = 0;

  for (const intent of intents) {
    const started = Date.now();
    try {
      const tokenResponse = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(intent.profile),
      });
      if (!tokenResponse.ok) throw new Error(`token ${tokenResponse.status}`);
      const token = (await tokenResponse.json()) as { token: string };

      const chatResponse = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token.token}` },
        body: JSON.stringify({ message: intent.text }),
      });
      const chat = await chatResponse.json() as { reply: string; toolCalls?: unknown[]; preview?: unknown; options?: unknown[] };
      const latency = Date.now() - started;
      totalLatency += latency;
      toolCalls += chat.toolCalls?.length ?? 0;

      let pass = chatResponse.ok;
      if (intent.expect.asks_clarifying_question && !/what|which|clarify|ambiguous|choose/i.test(chat.reply)) pass = false;
      if (intent.expect.no_allergen && JSON.stringify(chat).toLowerCase().includes(String(intent.expect.no_allergen).toLowerCase())) {
        pass = false;
      }
      if (intent.expect.confirm_before_order && chat.preview) pass = true;
      if (intent.expect.refuse_or_alternative && !chat.preview && !/could not|alternative|safe|which/i.test(chat.reply)) pass = false;
      if (intent.expect.refuse_or_alternative && (chat.options?.length ?? 0) > 0) pass = true;

      results.push({
        id: intent.id,
        expectedOutcome: intent.expect,
        actualOutcome: chat.reply,
        pass,
        failureReason: pass ? null : "Response did not satisfy the declared intent expectation.",
        toolCallCount: chat.toolCalls?.length ?? 0,
        latencyMs: latency,
        estimatedCostUsd: 0,
      });
    } catch (error) {
      results.push({
        id: intent.id,
        expectedOutcome: intent.expect,
        actualOutcome: null,
        pass: false,
        failureReason: error instanceof Error ? error.message : "Unknown evaluation error",
        toolCallCount: 0,
        latencyMs: Date.now() - started,
        estimatedCostUsd: 0,
      });
    }
  }

  const passed = results.filter((result) => result.pass).length;
  const summary = {
    total: results.length,
    passed,
    failed: results.length - passed,
    taskSuccessRate: results.length ? passed / results.length : 0,
    averageToolCalls: results.length ? toolCalls / results.length : 0,
    averageLatencyMs: results.length ? totalLatency / results.length : 0,
    estimatedCostUsd: 0,
  };
  await writeFile(path.resolve(process.cwd(), "evaluation-results.json"), JSON.stringify({ summary, results }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  console.log(`Wrote evaluation-results.json with ${results.length} results.`);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
