import { readFile } from "node:fs/promises";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

type RestaurantInput = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
};

type DishInput = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  price: number;
  prep_minutes: number;
  rating: number;
};

const prisma = new PrismaClient();
const datasetPath = path.resolve(__dirname, "../../dataset/twiggy_genie_v1");

async function load<T>(file: string): Promise<T[]> {
  return JSON.parse(await readFile(path.join(datasetPath, file), "utf8")) as T[];
}

async function main() {
  const [restaurants, dishes] = await Promise.all([
    load<RestaurantInput>("restaurants.json"),
    load<DishInput>("dishes.json"),
  ]);

  for (let offset = 0; offset < restaurants.length; offset += 100) {
    const batch = restaurants.slice(offset, offset + 100).map((restaurant) => {
      const data = {
        id: restaurant.id,
        name: restaurant.name,
        city: restaurant.city,
        cuisine: restaurant.cuisine,
        description: restaurant.description,
        lat: restaurant.lat,
        lng: restaurant.lng,
        rating: restaurant.rating,
        openHours: restaurant.open_hours,
        isOpen: restaurant.is_open,
        priceBand: restaurant.price_band,
      };
      return prisma.restaurant.upsert({
        where: { id: restaurant.id },
        create: data,
        update: data,
      });
    });
    await prisma.$transaction(batch);
  }

  for (let offset = 0; offset < dishes.length; offset += 500) {
    const batch = dishes.slice(offset, offset + 500).map((dish) => {
      const data = {
        id: dish.id,
        restaurantId: dish.restaurant_id,
        name: dish.name,
        vegType: dish.veg_type,
        jainFriendly: dish.jain_friendly,
        spiceLevel: dish.spice_level,
        allergens: dish.allergens == null ? null : JSON.stringify(dish.allergens),
        price: dish.price,
        prepMinutes: dish.prep_minutes,
        rating: dish.rating,
      };
      return prisma.dish.upsert({
        where: { id: dish.id },
        create: data,
        update: data,
      });
    });
    await prisma.$transaction(batch);
  }

  console.log(`Seeded ${restaurants.length} restaurants and ${dishes.length} dishes.`);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
