/**
 * The home page's own line-up: classics and chase cards picked by hand. It does
 * not follow the market, so it needs no request and looks the same on every visit.
 */
export type HomeCard = {
  /** Also its Pokemon TCG API id. */
  slug: string;
  name: string;
  set: string;
  /** The art's main colour, for the light behind the card. */
  glow: string;
};

/** Left to right. The middle card stands in front. */
export const HOME_FAN: HomeCard[] = [
  { slug: "neo1-9", name: "Lugia", set: "Neo Genesis", glow: "#7f9bea" },
  { slug: "ex15-101", name: "Mew ★ δ", set: "Dragon Frontiers", glow: "#e17d6b" },
  { slug: "base1-4", name: "Charizard", set: "Base Set", glow: "#e18b30" },
  { slug: "swsh7-215", name: "Umbreon VMAX", set: "Evolving Skies", glow: "#2ec3b2" },
  { slug: "swsh7-218", name: "Rayquaza VMAX", set: "Evolving Skies", glow: "#57b98a" },
];

/** In the order the ring turns, with eras and colours mixed. */
export const HOME_RING: HomeCard[] = [
  { slug: "ecard3-146", name: "Charizard", set: "Skyridge", glow: "#e17b1c" },
  { slug: "base1-2", name: "Blastoise", set: "Base Set", glow: "#3b9bbc" },
  { slug: "neo4-109", name: "Shining Mewtwo", set: "Neo Destiny", glow: "#6479ae" },
  { slug: "ex13-104", name: "Pikachu ★", set: "Holon Phantoms", glow: "#e1a13c" },
  { slug: "base3-5", name: "Gengar", set: "Fossil", glow: "#ac69af" },
  { slug: "ex8-107", name: "Rayquaza ★", set: "Deoxys", glow: "#6fb58c" },
  { slug: "neo2-13", name: "Umbreon", set: "Neo Discovery", glow: "#328fd7" },
  { slug: "sm9-170", name: "Latias & Latios GX", set: "Team Up", glow: "#e1a78f" },
  { slug: "gym2-2", name: "Blaine's Charizard", set: "Gym Challenge", glow: "#e18d0f" },
  { slug: "neo3-65", name: "Shining Gyarados", set: "Neo Revelation", glow: "#4f74c8" },
  { slug: "pop5-16", name: "Espeon ★", set: "POP Series 5", glow: "#c98ac4" },
  { slug: "base1-15", name: "Venusaur", set: "Base Set", glow: "#9fbf48" },
  { slug: "swsh11-186", name: "Giratina V", set: "Lost Origin", glow: "#dc9a70" },
  { slug: "neo4-107", name: "Shining Charizard", set: "Neo Destiny", glow: "#e1c25c" },
  { slug: "ecard2-H25", name: "Suicune", set: "Aquapolis", glow: "#7fb2d6" },
  { slug: "ex13-103", name: "Mewtwo ★", set: "Holon Phantoms", glow: "#95a4c8" },
  { slug: "base5-4", name: "Dark Charizard", set: "Team Rocket", glow: "#e17d69" },
  { slug: "neo4-106", name: "Shining Celebi", set: "Neo Destiny", glow: "#e14278" },
  { slug: "hgss4-94", name: "Gengar", set: "Triumphant", glow: "#8b4a8c" },
  { slug: "pop5-17", name: "Umbreon ★", set: "POP Series 5", glow: "#e1775a" },
  { slug: "neo1-17", name: "Typhlosion", set: "Neo Genesis", glow: "#e1ab50" },
  { slug: "ex10-113", name: "Entei ★", set: "Unseen Forces", glow: "#dbb97d" },
  { slug: "base1-10", name: "Mewtwo", set: "Base Set", glow: "#6b68c9" },
  { slug: "sv8pt5-161", name: "Umbreon ex", set: "Prismatic Evolutions", glow: "#e1a18c" },
];

/** The large scan. `next/image` turns it into a file of the size shown, once for everybody. */
export function homeCardPicture({ slug }: Pick<HomeCard, "slug">, size: "large" | "small" = "large") {
  return `https://images.pokemontcg.io/${slug.replace("-", "/")}${size === "large" ? "_hires" : ""}.png`;
}
