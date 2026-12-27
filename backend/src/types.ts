export type Diet = "any" | "veg" | "egg" | "eggetarian" | "nonveg" | "jain";

export type UserProfile = {
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  budget: number | null;
  lat: number | null;
  lng: number | null;
};

export type AuthenticatedUser = {
  id: string;
  profile: UserProfile;
};
