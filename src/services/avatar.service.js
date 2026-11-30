/**
 * Avatar customizer: validates a chosen avatar before it's saved. Only known trait values are
 * accepted (same lists as the web app's components/avatar/avatarModel.ts), so nothing arbitrary
 * ever ends up in the database or in someone else's browser.
 */

const ALLOWED = {
  base: ["male", "female"],
  age: ["kid", "teen", "adult", "mature"],
  skin: ["porcelain", "light", "warm", "tan", "honey", "brown", "deep", "ebony"],
  bg: ["sunshine", "olive", "mint", "sky", "lavender", "peach", "rose", "sand", "slate", "night"],
  hair: ["afro", "puffs", "fade", "buzz", "braids", "cornrows", "locs", "curls", "wavy", "straight", "ponytail", "bun", "bob", "long", "mohawk", "side_part", "bald"],
  hairColor: ["black", "dark_brown", "brown", "auburn", "blonde", "grey", "white", "blue", "pink", "purple"],
  facialHair: ["none", "stubble", "mustache", "goatee", "short_beard", "full_beard"],
  glasses: ["none", "round", "square", "sunglasses"],
  headwear: ["none", "cap", "beanie", "headband", "headwrap", "grad_cap"],
  accessory: ["none", "headphones", "earrings", "bow", "star_clips", "freckles", "pen"],
  outfit: ["tee", "hoodie", "uniform", "shirt_tie", "blazer", "sweater", "kaftan"],
  outfitColor: ["olive", "navy", "teal", "maroon", "mustard", "coral", "purple", "charcoal", "white"],
  expression: ["smile", "grin", "calm", "wink"],
};

const YOUNG = ["kid", "teen"];

/**
 * Returns a clean config or throws a 400. `null` clears the avatar (back to the default face).
 * Age rules: students pick kid/teen looks, everyone else adult/mature; facial hair only on
 * grown-up looks.
 */
const normalizeAvatar = (input, userType) => {
  if (input === null) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("Invalid avatar"), { status: 400 });
  const out = { v: 1 };
  for (const [key, values] of Object.entries(ALLOWED)) {
    const v = input[key];
    if (typeof v !== "string" || !values.includes(v)) {
      throw Object.assign(new Error(`Invalid avatar choice: ${key}`), { status: 400 });
    }
    out[key] = v;
  }
  const allowedAges = userType === "student" ? YOUNG : ["adult", "mature"];
  if (!allowedAges.includes(out.age)) out.age = allowedAges[0];
  if (YOUNG.includes(out.age)) {
    out.facialHair = "none";
    if (["grey", "white"].includes(out.hairColor)) out.hairColor = "black";
    if (["side_part", "bald"].includes(out.hair)) out.hair = "fade";
    if (["shirt_tie", "blazer"].includes(out.outfit)) out.outfit = "uniform";
    if (out.accessory === "pen") out.accessory = "none";
  } else {
    if (["blue", "pink", "purple"].includes(out.hairColor)) out.hairColor = "black";
    if (out.hair === "mohawk") out.hair = "fade";
    if (out.outfit === "uniform") out.outfit = "sweater";
    if (["bow", "star_clips"].includes(out.accessory)) out.accessory = "none";
  }
  return out;
};

/**
 * Teen Pack cartoon avatars (Teen Mode). Same idea: only known values, `null` = auto-generated.
 * Keep in step with web components/avatar/teenModel.ts.
 */
const TEEN_ALLOWED = {
  shape: ["blob", "note", "pill", "sparkle", "pencil", "bubble", "orb"],
  color: ["sun", "tangerine", "leaf", "sky", "cobalt", "grape", "berry", "candy", "snow"],
  bg: ["sun", "tangerine", "leaf", "sky", "cobalt", "grape", "berry", "candy", "snow"],
  pattern: ["none", "swirls", "rays", "dots", "confetti"],
  eyes: ["happy", "dots", "squint", "sleepy", "wide", "wink", "stars"],
  brows: ["none", "raised", "determined", "worried"],
  mouth: ["smile", "grin", "open", "flat", "tongue", "smirk"],
  lines: ["ink", "tone", "white"],
  accent: ["none", "sparkle", "check", "exclaim", "blush", "tape", "headphones"],
};

const normalizeTeenAvatar = (input) => {
  if (input === null) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("Invalid cartoon avatar"), { status: 400 });
  const out = { v: 1, kind: "teen" };
  for (const [key, values] of Object.entries(TEEN_ALLOWED)) {
    const v = input[key];
    if (typeof v !== "string" || !values.includes(v)) throw Object.assign(new Error(`Invalid cartoon avatar choice: ${key}`), { status: 400 });
    out[key] = v;
  }
  return out;
};

module.exports = { normalizeAvatar, normalizeTeenAvatar, AVATAR_OPTIONS: ALLOWED, TEEN_AVATAR_OPTIONS: TEEN_ALLOWED };
