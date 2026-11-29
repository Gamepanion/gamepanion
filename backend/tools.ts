// The tools Claude gets, in one table; mcp.ts offers them to a connected client. Each runs as the player it is given, over the same
// domain functions the pages use, so who sees what and how much it gives away is decided in the domain (spoilers.ts), never by Claude.
// Results carry paths; mcp.ts makes them absolute. Every result also carries `guidance`: what Claude should do now, worked out here from
// what the domain returned. It is built only from those results, which came through the gate, so it can't name what the player hasn't
// found or another player's log.
import * as z from "zod";
import { briefing, type Briefing } from "./briefing";
import { buildOf } from "./builds";
import { codexOf, type CodexView } from "./codex";
import { correct, TARGETS, type Corrected } from "./correct";
import { InvalidInputError } from "./errors";
import { findPlaythrough, type PlaythroughView } from "./games";
import { itemsOf, type ItemView } from "./items";
import { missed, STALE_AFTER, type Missed } from "./missed";
import { questsOf, type QuestView } from "./quests";
import { record, type Recorded } from "./record";
import { githubIssueUrl, REPORT_KINDS, reportEndpoint, reportUrl } from "./report";
import { ChangeInput, Day, RecordInput, Spoiler } from "./schemas";
import { tagsInPlaythrough } from "./tags-in-use";
import { goalLabel, type GoalView } from "./goals";
import { todosOf, TODO_TARGETS } from "./todos";
import {
  BACKGROUND_LEVELS,
  CODEX_KINDS,
  CODEX_STATUSES,
  EFFECTS,
  ENTRY_KINDS,
  GOAL_KINDS,
  GOAL_STATUSES,
  OPEN_STATUSES,
  PLAYTHROUGH_STATUSES,
  QUEST_STATUSES,
  SPOILER_LEVELS,
  TODO_STATUSES,
  TRUST_LEVELS,
  type Player,
  type SpoilerLevel,
} from "./types";
import { BackgroundJson } from "./http/schemas";
import { moreAbove } from "./hidden";
import { search, SEARCH_KINDS, type Candidate } from "./search";
import { keyStorageEnabled } from "./keys";
import { isFrozen } from "./access";
import { portalFor, pricingPlans, startCheckout, subscriptionOf } from "./billing/flow";
import { OWN_LICENSE, thirdPartyLicenses } from "./licenses";
import { readOperatorPage } from "./operator";
import {
  aboutPath,
  LICENSES_URL,
  accountDataPath,
  siteUrl,
  accountExportPath,
  accountKeyPath,
  homePath,
  inText,
  playthroughPath,
  subscribePath,
  tabPath,
} from "./urls";

export type Tool = {
  name: string;
  description: string;
  input: z.ZodObject;
  /** What a result holds, `guidance` left out (Sesamcp adds it) and with it. */
  body: z.ZodObject;
  output: z.ZodObject;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  /** Checks `args` against `input` (a mismatch is an InvalidInputError, a refusal the caller reports), runs as `p`, and returns the
   * result as `output` declares it, `guidance` included: fields the schema doesn't name are dropped. */
  run(p: Player, args: unknown): Promise<Record<string, unknown> & { guidance: string[] }>;
};

const Next = z
  .array(z.string())
  .describe("What to do now, worked out from what this call did: follow it before you answer the player. Empty when there is nothing to do");
type Next = string[];

const ok = <S extends z.ZodType>(_schema: S, body: z.input<S>, guidance: Next = []) => ({ ...(body as object), guidance }) as z.input<S> & { guidance: Next };

function check<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new InvalidInputError(r.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; "));
  return r.data;
}

function tool<I extends z.ZodObject, O extends z.ZodObject>(t: {
  name: string;
  description: string;
  input: I;
  output: O;
  annotations: Tool["annotations"];
  handler: (p: Player, args: z.output<I>) => Promise<z.input<O> & { guidance: Next }>;
}): Tool {
  const output = t.output.extend({ guidance: Next });
  return {
    name: t.name,
    description: t.description,
    input: t.input,
    body: t.output,
    output,
    annotations: t.annotations,
    async run(p, args) {
      return output.parse(await t.handler(p, check(t.input, args))) as Record<string, unknown> & { guidance: string[] };
    },
  };
}

// ---- Shapes -------------------------------------------------------------------------------------------------------------------

const Url = z.string().describe("Its page in the web app, as an absolute URL: give it to the player when they may want to look");

const ReportJson = z.object({
  url: z.string().describe("Where the player sends it: the report page, filled in, or without one a new GitHub issue"),
  github: z.string().describe("A new issue on Gamepanion's GitHub, filled in, for a player with an account there"),
});
const SubscriptionJson = z.object({
  sold: z.boolean().describe("Whether this instance sells subscriptions; false: every feature is open to everyone"),
  free: z.boolean().describe("Whether the operator gave this player every game and the chat for free (GAMEPANION_FREE_PLAYERS): nothing to buy"),
  subscribed: z.boolean(),
  plan: z.enum(["standard", "hostedAi"]).nullable().describe("What the player has: the subscription, or with the in-app chat on the instance's AI"),
  validUntil: z.string().nullable().describe("When the paid period ends, YYYY-MM-DD"),
  renews: z.boolean().describe("Whether it renews at validUntil; false once cancelled: it ends then"),
  url: z
    .string()
    .nullable()
    .describe("The link to give the player: the checkout for the plan asked for, else their Creem customer portal, else the plans page"),
  plans: z
    .array(
      z.object({
        plan: z.enum(["standard", "hostedAi"]),
        period: z.enum(["month", "year"]),
        name: z.string(),
        amount: z.number().describe("In minor units: 499 is 4.99"),
        currency: z.string(),
      }),
    )
    .describe("What is sold, as the payment provider holds it"),
});

const ABOUT_PAGES = ["terms", "privacy", "imprint", "pricing", "licenses"] as const;
const AboutJson = z.object({
  page: z.enum(ABOUT_PAGES),
  url: Url.nullable().describe("The page in the web app; null when the instance has none"),
  text: z.string().nullable().describe("The page as the operator wrote it, Markdown; null for licenses and for a page the instance doesn't have"),
  own: z
    .object({ name: z.string(), license: z.string(), source: z.string().describe("Where the source code is") })
    .nullable()
    .describe("For licenses: Gamepanion's own license"),
  packages: z
    .array(z.object({ name: z.string(), version: z.string().nullable(), license: z.string().nullable() }))
    .describe("For licenses: the third-party packages shipped, with their licenses"),
  plans: z
    .array(
      z.object({
        tier: z.enum(["standard", "hostedAi"]).describe("standard, or with the in-app chat on the instance's AI"),
        period: z.enum(["month", "year"]),
        name: z.string(),
        amount: z.number().describe("In minor units: 499 is 4.99"),
        currency: z.string(),
        taxIncluded: z.boolean(),
      }),
    )
    .describe("For pricing: the plans sold, as the payment provider holds them; empty where nothing is sold"),
});

const TodoRefJson = z
  .array(
    z.object({ id: z.string().describe("For record (todos with id) or correct"), text: z.string(), localText: z.string().nullable(), suggested: z.boolean() }),
  )
  .describe("The open to-dos about it; suggested ones are yours, not the player's yet");

const TodoJson = z.object({
  id: z.string().describe("For record (todos with id, to close it) or correct"),
  text: z.string().describe("The player's words"),
  localText: z.string().nullable().describe("The same with the game's own names"),
  status: z.enum(TODO_STATUSES),
  suggested: z.boolean().describe("Proposed by you; the player hasn't taken it yet"),
  about: z
    .object({ what: z.enum(TODO_TARGETS), id: z.string(), name: z.string(), url: Url })
    .nullable()
    .describe("The quest, item or codex entry it is about"),
});

const SourceJson = z.object({
  url: z.string(),
  title: z.string().nullable(),
  facts: z.string().nullable().describe("What was taken from the page"),
  on: Day.nullable().describe("When it was added"),
});

const ReferenceJson = SourceJson.extend({
  facts: z.string().nullable().describe("What the site is good for"),
  trust: z
    .enum(TRUST_LEVELS)
    .describe("high (official guides, wikis), medium (guide sites), low (forums, Steam discussions, single comments): weigh what you find there by it"),
});

const PlaythroughJson = z.object({
  id: z.string(),
  label: z.string().describe("NG, NG+, or what the player calls this run"),
  status: z.enum(PLAYTHROUGH_STATUSES),
  language: z.string().nullable().describe("The language the game is played in, when known"),
  lastPlayedOn: Day.nullable(),
  character: z
    .object({ name: z.string().nullable(), class: z.string().nullable(), localClass: z.string().nullable().describe("The class in the game's own language") })
    .nullable()
    .describe("Who the player plays in this run; null until filed"),
  notes: z.string().nullable().describe("The player's own notes on this run"),
  settings: z
    .object({
      background: z.enum(BACKGROUND_LEVELS).describe("How much Claude adds on its own when filing: none, light, useful, everything"),
      spoilers: z.enum(SPOILER_LEVELS).describe("What shows without asking; above it Claude only offers"),
    })
    .describe("The player's settings for this run (ADR 0016)"),
  game: z.object({
    id: z.string(),
    title: z.string(),
    platform: z.string().nullable(),
    description: z.string().nullable().describe("What it is, as the game describes it"),
    notes: z.string().nullable().describe("The player's own notes"),
    references: z.array(ReferenceJson).describe("The sites kept for this game, by trust, high first: where you look things up when the player asks"),
    itemKinds: z
      .array(z.object({ key: z.string().describe("What an item's kind holds"), name: z.string(), localName: z.string().nullable() }))
      .describe("The game's inventory groups, in the player's order: file an item's kind with one of these keys"),
  }),
  url: Url,
});

// The playthrough as every read but briefing gives it: which run, its settings and its link. The game's notes, references and inventory
// groups come with briefing (references also in the next of item and codex, where Claude looks things up); repeating them in every
// result cost the most of its tokens.
const PlaythroughShortJson = PlaythroughJson.pick({ id: true, label: true, status: true, language: true, character: true, settings: true, url: true }).extend({
  game: z.object({ id: z.string(), title: z.string() }),
});

const EntryJson = z.object({
  id: z.string().describe("For correct"),
  kind: z.enum(ENTRY_KINDS),
  text: z.string(),
  spoiler: Spoiler.describe("none for what the player found; hint or full only when this call asked for them"),
  on: Day.nullable().describe("The day of the session it was filed in"),
});

const QuestJson = z.object({
  id: z.string(),
  name: z.string(),
  localName: z.string().nullable().describe("The name in the game's own language"),
  giver: z.string().nullable(),
  description: z.string().nullable().describe("What the quest is about, as the game describes it"),
  notes: z.string().nullable().describe("The player's own notes"),
  location: z.string().nullable().describe("Where it started"),
  status: z.enum(QUEST_STATUSES),
  nextStep: z.string().nullable().describe("The latest next step this call may show"),
  background: BackgroundJson,
  todos: TodoRefJson,
  url: Url,
});

const StatJson = z.object({
  key: z.string(),
  name: z.string(),
  localName: z.string().nullable(),
  value: z.number(),
  change: z.number().nullable().describe("Since the snapshot before; null for the first"),
});

const ItemJson = z.object({
  id: z.string(),
  name: z.string(),
  localName: z.string().nullable(),
  description: z.string().nullable().describe("What it is, as the game describes it"),
  notes: z.string().nullable().describe("The player's own notes"),
  kind: z.string().nullable(),
  verdict: z.string().nullable(),
  quantity: z.number().nullable().describe("How many the player has; null when it isn't counted"),
  attributes: z.record(z.string(), z.union([z.string(), z.number()])).describe("Its numbers, by the game's names"),
  against: z
    .array(
      z.object({
        codex: z.object({ id: z.string(), name: z.string(), kind: z.enum(CODEX_KINDS), url: Url }),
        effect: z
          .enum(EFFECTS)
          .describe("very good: its weak spot; good: use it; neutral: no better or worse; bad: they resist it; very bad: they heal from it or it backfires"),
        note: z.string().nullable(),
      }),
    )
    .describe("Codex entries it works on, best first, from very good to very bad"),
  sources: z.array(SourceJson).describe("Where its facts come from"),
  background: BackgroundJson,
  todos: TodoRefJson,
  url: Url,
});

const CodexJson = z.object({
  id: z.string().describe("For record (codex with id) or correct"),
  kind: z.enum(CODEX_KINDS),
  name: z.string(),
  localName: z.string().nullable(),
  description: z.string().nullable().describe("What it is, as the game describes it"),
  location: z.string().nullable().describe("Where the player met it"),
  status: z.enum(CODEX_STATUSES),
  attempts: z.number().nullable().describe("A boss: the player's tries so far"),
  beatenOn: Day.nullable(),
  weaknesses: z.array(z.string()),
  resistances: z.array(z.string()),
  strategy: z.string().nullable(),
  notes: z.string().nullable(),
  spoiler: Spoiler.describe("none for what the player met; hint or full only when this call asked for them"),
  sources: z.array(SourceJson).describe("Where its weaknesses and strategy come from"),
  counters: z
    .array(
      z.object({
        item: z.object({ id: z.string(), name: z.string(), kind: z.string().nullable(), quantity: z.number().nullable(), url: Url }),
        effect: z
          .enum(EFFECTS)
          .describe("very good: its weak spot; good: use it; neutral: no better or worse; bad: they resist it; very bad: they heal from it or it backfires"),
        note: z.string().nullable(),
      }),
    )
    .describe("The player's items rated against it, best first, from very good to very bad, with how many they have"),
  background: BackgroundJson,
  todos: TodoRefJson.describe("The open to-dos about it (\"what's left to do here?\"); suggested ones are yours, not the player's yet"),
  url: Url,
});

const ItemDetailJson = ItemJson.extend({
  location: z.string().nullable().describe("Where it was found"),
  equipped: z.boolean(),
  spoiler: Spoiler.describe("none for what the player found; hint or full only when this call asked for them"),
});

// A list (item or codex without a name, of more than DETAIL_UP_TO rows) gives each row in short; one asked for by name, or a short list,
// comes whole. A whole inventory with every description, background line and source was the largest result by far. A row has no link
// (the lookup by name gives it), says nothing of being equipped (equipped lists that) and names its spoiler level only above none.
const DETAIL_UP_TO = 5;
const RowSpoiler = Spoiler.optional().describe("Only for a row above none, shown because this call asked for it");
const ItemRowJson = ItemDetailJson.pick({ id: true, name: true, localName: true, kind: true, quantity: true, verdict: true }).extend({ spoiler: RowSpoiler });
const CodexRowJson = CodexJson.pick({
  id: true,
  kind: true,
  name: true,
  localName: true,
  location: true,
  status: true,
  beatenOn: true,
  weaknesses: true,
  resistances: true,
}).extend({ spoiler: RowSpoiler });
const row = <S extends z.ZodObject>(schema: S, x: { spoiler: SpoilerLevel }) => ({ ...schema.parse(x), spoiler: x.spoiler === "none" ? undefined : x.spoiler });
const ROWS_NEXT = (what: "item" | "codex") =>
  `This is the short list. For one ${what === "item" ? "item's numbers, notes" : "entry's strategy, notes"}, background and sources, call ${what} with its name.`;

const PlanJson = z.object({
  summary: z.string().nullable(),
  mainStat: z.string().nullable(),
  targets: z.record(z.string(), z.number()).describe("The player's stat goals, by stat (the open one, else the last reached)"),
});

const GoalJson = z.object({
  id: z.string().describe("For record (goals with id) or correct"),
  kind: z.enum(GOAL_KINDS),
  label: z.string().describe("The goal in a few words: Vigor 20, level 40, an item and what to do with it, or the note"),
  stat: z.string().nullable().describe("A stat goal's key"),
  target: z.number().nullable(),
  current: z.number().nullable().describe("Where the latest snapshot is, for a stat or level goal"),
  item: z.object({ id: z.string(), name: z.string(), url: Url }).nullable(),
  text: z.string().nullable().describe("A note goal's goal, or why"),
  notes: z.string().nullable().describe("The player's own notes"),
  rank: z.number().describe("1 is first"),
  status: z.enum(GOAL_STATUSES),
  suggested: z.boolean().describe("Proposed by you or a guide; the player hasn't agreed yet"),
  reachedOn: Day.nullable(),
});
const goalJson = (g: GoalView): z.input<typeof GoalJson> => ({ ...g, label: goalLabel(g), stat: g.stat?.key ?? null });
const SnapshotJson = z.object({
  id: z.string().describe("For correct"),
  takenOn: Day,
  level: z.number().nullable(),
  stats: z.array(StatJson),
  notes: z.string().nullable().describe("The player's own notes"),
});

const playthroughJson = (t: PlaythroughView): z.input<typeof PlaythroughJson> => t;
const questJson = (q: QuestView): z.input<typeof QuestJson> => q;

// ---- record ---------------------------------------------------------------------------------------------------------------------

// What full-text search finds for each row a record just started (ADR 0022): names the player may have meant instead.
const alike = (rows: { id: string; name: string }[], similar: Map<string, Candidate[]>) => {
  const lines = rows
    .filter((x) => similar.get(x.id)?.length)
    .map(
      (x) =>
        `${x.name} could be ${similar
          .get(x.id)!
          .map((c) => `${c.name} (id ${c.id})`)
          .join(" or ")}`,
    );
  return lines.length ? ` Similar names already there: ${lines.join("; ")}.` : "";
};

const RecordedJson = z.object({
  sessionId: z.string(),
  url: Url,
  playthrough: PlaythroughShortJson,
  quests: z.array(z.object({ id: z.string(), name: z.string(), status: z.enum(QUEST_STATUSES), created: z.boolean(), url: Url })),
  items: z.array(z.object({ id: z.string(), name: z.string(), created: z.boolean(), equipped: z.boolean(), url: Url })),
  newItemKinds: z.array(z.string()).describe("Inventory group keys this game hadn't had"),
  newTags: z.array(z.string()).describe("Tags this game hadn't had"),
  stats: z.object({ id: z.string(), level: z.number().nullable(), newNames: z.array(z.string()).describe("Stat keys this game hadn't had") }).nullable(),
  build: z.boolean().describe("Whether the build plan or its goals changed"),
  goals: z
    .array(z.object({ id: z.string(), label: z.string(), status: z.enum(GOAL_STATUSES), suggested: z.boolean(), created: z.boolean() }))
    .describe("The goals this call set or changed"),
  reached: z.array(z.string()).describe("Goals this session's snapshot got to"),
  codex: z
    .array(z.object({ id: z.string(), kind: z.enum(CODEX_KINDS), name: z.string(), status: z.enum(CODEX_STATUSES), created: z.boolean(), url: Url }))
    .describe("The codex entries this call filed or changed"),
  carried: z.number().nullable().describe("Open goals taken along from carryFrom; null when nothing was carried"),
  todos: z
    .array(z.object({ id: z.string(), text: z.string(), status: z.enum(TODO_STATUSES), suggested: z.boolean(), created: z.boolean() }))
    .describe("The to-dos this call added, closed or changed"),
  carriedTodos: z.number().nullable().describe("Open to-dos taken along from carryFrom; null when nothing was carried"),
});

// What "add background" means at each level of the setting (ADR 0016).
const DEPTH = {
  light: "one line on what each is",
  useful: "what is worth knowing about each: stats and scaling, where it is found, a short lore note, a tip when it fits",
  everything: "everything worth knowing about each: lore and story context, how it ties in, strategy and build advice, stats and where it is found",
} as const;

function backgroundNext(r: Recorded): string | null {
  const t = r.playthrough;
  const level = t.settings.background;
  if (level === "none") return null;
  const rows = [
    ...r.items.map((x) => `item ${x.name} (${x.id})`),
    ...r.codex.map((x) => `codex ${x.name} (${x.id})`),
    ...r.quests.map((x) => `quest ${x.name} (${x.id})`),
  ];
  if (!rows.length) return null;
  return `The player's background setting for ${t.game.title} ${t.label} is ${level}: add ${DEPTH[level]} of what was filed just now: ${rows.join(", ")}. Look it up yourself on the game's references${t.game.references.length ? ` (by trust: ${referencesByTrust(t)})` : ""}, or say it is your own knowledge, then file it with correct (that what and id, addBackground): each line in your own words, with the page it comes from as its source (${WEIGH_SHORT}), and an honest spoiler level (hint when it names what the player hasn't reached, full when it gives away an outcome, a fate or a story event). Lines a row has already are skipped. Tell the player in a line what you added, and read out nothing above their spoiler setting (${t.settings.spoilers}). They change how much you add on the playthrough's Settings tab: ${inText(tabPath(t.id, "settings"))}.`;
}

function recordNext(r: Recorded, similar: Map<string, Candidate[]> = new Map()): Next {
  const next: Next = [];
  const t = r.playthrough;
  if (t.createdGame)
    next.push(
      `Gamepanion had no game called ${t.game.title}: a new game was started, with the playthrough ${t.label}. Tell the player, so a misspelt title can be fixed.`,
    );
  else if (t.createdPlaythrough) next.push(`A new playthrough of ${t.game.title} was started: ${t.label}. Tell the player.`);
  const parts = [
    r.quests.length && `${r.quests.length} quest${r.quests.length === 1 ? "" : "s"}`,
    r.stats && "a stat snapshot",
    r.build && "the build plan",
    r.items.length && `${r.items.length} item${r.items.length === 1 ? "" : "s"}`,
    r.todos.length && `${r.todos.length} to-do${r.todos.length === 1 ? "" : "s"}`,
  ].filter(Boolean);
  next.push(
    `Read back in a sentence or two what was filed from the session of ${r.playedOn}${parts.length ? `: ${parts.join(", ")}` : " (only the transcript)"}, with its link: ${inText(r.url)}.`,
  );
  const fresh = r.quests.filter((q) => q.created);
  if (fresh.length && !t.createdPlaythrough)
    next.push(
      `New quests: ${fresh.map((q) => q.name).join(", ")}. If one is another name of a quest already open, ask the player, and file it under that quest's id instead.${alike(fresh, similar)}`,
    );
  for (const q of r.quests.filter((x) => x.status === "done" && x.statusBefore !== "done"))
    next.push(`${q.name} is now done: say so, and if the player only advanced it, set it back to open with record.`);
  if (r.references)
    next.push(
      `${t.game.title} has ${r.references === 1 ? "a reference" : `${r.references} references`} kept now, by trust: ${referencesByTrust(t)}. Look things up there when they ask. ${WEIGH}`,
    );
  for (const c of r.codex.filter((x) => x.status === "beaten" && x.statusBefore !== "beaten"))
    next.push(`${c.name} is beaten: say so, and if the player only got further, set it back to met with correct.`);
  const freshCodex = r.codex.filter((x) => x.created);
  if (freshCodex.length && !t.createdPlaythrough)
    next.push(
      `New in the codex: ${freshCodex.map((x) => `${x.name} (${x.kind})`).join(", ")}. If one is another name of an entry already there, ask the player and correct it.${alike(freshCodex, similar)}`,
    );
  if (r.codex.some((x) => x.spoiler !== "none")) next.push("Some codex entries are marked as spoilers: briefings leave them out.");
  const bg = backgroundNext(r);
  if (bg) next.push(bg);
  if (r.reached.length) next.push(`Goals reached with this snapshot: ${r.reached.join(", ")}. Tell the player, and name what comes next in their plan.`);
  const suggested = r.goals.filter((g) => g.suggested && g.status === "open");
  if (suggested.length)
    next.push(
      `Filed as suggestions, not the player's yet: ${suggested.map((g) => g.label).join(", ")}. Ask whether they agree; if so, record goals with each id and suggested false.`,
    );
  if (r.carried !== null)
    next.push(
      `Taken along from the earlier playthrough: the character, the build plan, ${r.carried} open goal${r.carried === 1 ? "" : "s"} and ${r.carriedTodos ?? 0} open to-do${r.carriedTodos === 1 ? "" : "s"}. Read them back and ask which still hold.`,
    );
  const doneTodos = r.todos.filter((x) => !x.created && x.status === "done");
  if (doneTodos.length)
    next.push(
      `Ticked off: ${doneTodos.map((x) => x.text).join("; ")}. Say so; if the player didn't finish one, open it again with record (todos, id, status open).`,
    );
  const newTodos = r.todos.filter((x) => x.created && !x.suggested);
  if (newTodos.length) next.push(`On the player's to-do list now: ${newTodos.map((x) => x.text).join("; ")}.`);
  const suggestedTodos = r.todos.filter((x) => x.suggested && x.status === "open");
  if (suggestedTodos.length)
    next.push(
      `Filed as suggested to-dos, not the player's yet: ${suggestedTodos.map((x) => x.text).join("; ")}. Ask whether they want them; if so, record todos with each id and suggested false.`,
    );
  if (r.newItemKinds.length)
    next.push(
      `New inventory group${r.newItemKinds.length === 1 ? "" : "s"} for ${t.game.title}: ${r.newItemKinds.map((k) => `${k.name}${k.localName ? ` (${k.localName})` : ""}, key ${k.key}`).join("; ")}. Check the names with the player, the game's own as localName (record itemKinds); if one is a group already there under another name, move its items with correct.`,
    );
  if (r.newTags.length) next.push(`New tag${r.newTags.length === 1 ? "" : "s"} for ${t.game.title}: ${r.newTags.join(", ")}. Tell the player.`);
  if (r.stats?.newNames.length)
    next.push(
      `New stat keys for ${t.game.title}: ${r.stats.newNames.map((n) => n.key).join(", ")}. Use these keys in every later snapshot; check that they match the game's stat screen.`,
    );
  const hidden = r.quests.some((q) => q.entries.some((e) => e.spoiler !== "none")) || r.items.some((i) => i.spoiler !== "none");
  if (hidden) next.push("Some of what you filed is marked as a spoiler: briefings leave it out, and it shows only when the player asks for hints.");
  return next;
}

// ---- briefing and open_threads --------------------------------------------------------------------------------------------------

const PlaythroughRefInput = {
  playthroughId: z.string().optional().describe("A playthrough's id. Without it and without game: the one played most recently"),
  game: z.string().optional().describe("A game's title: its playthrough played most recently"),
};

// In the order of BRIEFING_SECTIONS (briefing.ts), the Overview tab's order too.
const BriefingJson = z.object({
  playthrough: PlaythroughJson.nullable().describe("Null when the player has no playthrough yet (of that game)"),
  lastSession: z.object({ id: z.string(), playedOn: Day, summary: z.string(), notes: z.string().nullable(), url: Url }).nullable(),
  openQuests: z.array(QuestJson.extend({ lastLog: EntryJson.nullable() })).describe("Open first, then blocked"),
  todos: z.array(TodoJson).describe("The player's open to-dos, in the order they were added"),
  suggestedTodos: z.array(TodoJson).describe("Open to-dos you proposed that the player hasn't taken yet: mention them apart, as suggestions"),
  build: z.object({
    plan: PlanJson.nullable(),
    goals: z.array(GoalJson).describe("Open goals first, by rank (the player's, then suggestions), then the reached ones"),
    current: SnapshotJson.nullable().describe("The latest snapshot"),
  }),
  bosses: z.array(CodexJson).describe("Bosses the player met and hasn't beaten yet, with their tries, weaknesses, strategy and counters"),
  equipped: z.array(ItemJson),
  others: z.array(PlaythroughShortJson).describe("The player's other playthroughs, most recently played first"),
  tags: z
    .array(z.object({ id: z.string(), name: z.string(), count: z.number() }))
    .describe("The tags in use in this playthrough, most used first: reuse them when you file tags"),
});

const NO_ADDING =
  "Name only what is listed here: never add steps, places, bosses or outcomes from your own knowledge of the game, unless the player asks for hints (open_threads with reveal).";

// The player's spoiler setting is what shows without asking (ADR 0016). Above it Claude offers, and only after a yes asks again with
// reveal; a read says that more is there, never what or how much.
const offerMore = (t: PlaythroughView) =>
  `There is more filed for ${t.game.title} ${t.label} than the player's spoiler setting (${t.settings.spoilers}) shows. Never say what it is or how much, and never hint at it. You may offer it once, in a few words ("there are hints for this, want them?"); only after a yes, ask again with reveal and warn before you read it out. If they'd rather always see more, they raise their spoiler setting on the playthrough's Settings tab: ${inText(tabPath(t.id, "settings"))}.`;
const LEVEL = { none: 0, hint: 1, full: 2 } as const;
/** The reveal of a read: what the player asked for just now, else their setting. */
const revealFor = (t: PlaythroughView | null, asked: SpoilerLevel | undefined): SpoilerLevel => asked ?? t?.settings.spoilers ?? "none";
/** Whether this read shows more than the player's setting: they asked for it just now. */
const beyond = (t: PlaythroughView | null, reveal: SpoilerLevel) => !!t && LEVEL[reveal] > LEVEL[t.settings.spoilers];

function briefingNext(b: Briefing, more: boolean): Next {
  if (!b.playthrough)
    return [
      b.others.length
        ? `No playthrough matches. The player has: ${b.others.map((t) => `${t.game.title} ${t.label} (id ${t.id})`).join(", ")}. Ask which one they mean.`
        : `Gamepanion has no game for this player yet. Ask what they are playing, and file their first session with record. Until then their Gamepanion's home page shows how to start: ${inText(homePath())}.`,
    ];
  const next: Next = [];
  const t = b.playthrough;
  next.push(
    b.lastSession
      ? `Start with where the player left off: the session of ${b.lastSession.playedOn}. The same briefing is the Overview of the playthrough's page: ${inText(playthroughPath(t.id))}.`
      : `Nothing has been recorded in ${t.game.title} ${t.label} yet: ask what happened so far and file it with record.`,
  );
  if (b.openQuests.length) next.push(NO_ADDING);
  if (more) next.push(offerMore(t));
  const open = b.build.goals.filter((g) => g.status === "open");
  const mine = open.filter((g) => !g.suggested);
  if (mine.length)
    next.push(
      `The player's plan, in order: ${mine.map((g) => (g.current !== null && g.target !== null ? `${goalLabel(g)} (now ${g.current})` : goalLabel(g))).join("; ")}. Say what comes next.`,
    );
  if (b.todos.length) next.push(`On the player's to-do list: ${b.todos.map((x) => x.text).join("; ")}. Mention it after the plan.`);
  if (b.suggestedTodos.length)
    next.push(`To-dos you suggested, not taken yet: ${b.suggestedTodos.map((x) => x.text).join("; ")}. Mention them as suggestions, apart from the player's.`);
  if (b.bosses.length)
    next.push(
      `In the way: ${b.bosses.map((x) => `${x.name}${x.attempts ? ` (${x.attempts} tries)` : ""}`).join(", ")}. Mention them; for help, call codex with the name.`,
    );
  const proposed = open.filter((g) => g.suggested);
  if (proposed.length) next.push(`Suggested, not agreed yet: ${proposed.map((g) => goalLabel(g)).join("; ")}. Mention them as suggestions, after the plan.`);
  const blocked = b.openQuests.filter((q) => q.status === "blocked");
  if (blocked.length)
    next.push(`${blocked.map((q) => q.name).join(", ")} wait${blocked.length === 1 ? "s" : ""} on the game, not the player: mention them last.`);
  if (b.others.length)
    next.push(`This is ${t.game.title} ${t.label}; the player has other playthroughs too (in others). If they meant another one, call briefing with its id.`);
  return next;
}

const ThreadsJson = z.object({
  playthrough: PlaythroughShortJson.nullable(),
  reveal: Spoiler.describe("What this call was allowed to show"),
  quests: z
    .array(
      QuestJson.extend({
        entries: z.array(EntryJson).describe("Oldest first: without quest, the last few and every earlier decision; with quest, the whole log"),
        earlier: z.number().describe("Older entries left out here; open_threads with quest gives them"),
      }),
    )
    .describe("Open first, then blocked; most recently changed first"),
  todos: z.array(TodoJson).describe("The player's open to-dos"),
  suggestedTodos: z.array(TodoJson).describe("Open to-dos you proposed that the player hasn't taken yet"),
});

// A quest's log as open_threads lists it (ADR 0028): its last RECENT_ENTRIES entries, where the player is, and every earlier decision,
// since a choice made long ago still shapes the quest. What is left out is counted, and the whole log is one call away (quest).
const RECENT_ENTRIES = 5;
const recentLog = (q: QuestView) => {
  const from = Math.max(0, q.entries.length - RECENT_ENTRIES);
  const entries = q.entries.filter((e, i) => i >= from || e.kind === "decision");
  return { ...q, entries, earlier: q.entries.length - entries.length };
};

const threadsNext = (
  t: PlaythroughView | null,
  reveal: SpoilerLevel,
  quests: QuestView[],
  more: boolean,
  todos = 0,
  short: { name: string; earlier: number }[] = [],
): Next => {
  if (!t) return ["The player has no such playthrough yet. Ask what they are playing."];
  if (!quests.length)
    return [
      `No quest is open in ${t.game.title} ${t.label}${todos ? ", but the to-do list isn't empty: name those" : ""}. Tell the player; don't suggest quests from your own knowledge of the game.`,
    ];
  const next: Next = [NO_ADDING.replace(", unless the player asks for hints (open_threads with reveal)", "")];
  if (short.length)
    next.push(
      `Older log entries are left out (${short.map((q) => `${q.name}: ${q.earlier}`).join(", ")}); the decisions are all here. When the player asks about what happened earlier in one of them, call open_threads with quest (its id or name) for its whole log before you answer.`,
    );
  if (more) next.push(offerMore(t));
  if (beyond(t, reveal))
    next.push(
      `The player asked for ${reveal === "hint" ? "hints" : "full spoilers"}: entries marked ${reveal === "hint" ? "hint" : "hint or full"} give away more than they found. Warn them once, and read out only those for the quest they asked about.`,
    );
  return next;
};

// ---- item -----------------------------------------------------------------------------------------------------------------------

const CandidatesJson = z
  .array(z.object({ kind: z.enum(SEARCH_KINDS), id: z.string(), name: z.string(), url: Url }))
  .describe("When the name matched nothing exactly and several entries could be meant: ask the player which one, then call again with its name");

const ItemLookupJson = z.object({
  playthrough: PlaythroughShortJson.nullable(),
  reveal: Spoiler.describe("What this call was allowed to show"),
  detail: z.boolean().describe("Whether items are whole; false: a short list, call again with a name for one item"),
  items: z
    .array(z.union([ItemDetailJson, ItemRowJson]))
    .describe("The player's items whose name contains the one asked for (all of them without a name), equipped first; in short when there are many"),
  tags: z
    .array(z.object({ id: z.string(), name: z.string(), count: z.number() }))
    .describe("The tags in use in this playthrough, most used first: reuse them when you file tags"),
  build: z.object({
    plan: PlanJson.nullable(),
    goals: z.array(GoalJson).describe("Open goals first, by rank, then the reached ones"),
    current: SnapshotJson.nullable().describe("The latest snapshot"),
  }),
  equipped: z.array(ItemDetailJson).describe("What the player has equipped now, to compare with"),
  candidates: CandidatesJson,
});

// Where Claude looks things up (ADR 0008): Gamepanion never fetches a page; it says where the player wants Claude to look, and keeps what
// Claude found with its link.
// The game's references by trust, high first, each with its level, and how to weigh what is found on them (#58, #95). A page found is a
// source and has no trust of its own: it counts as much as the reference whose site it is on.
const referencesByTrust = (t: PlaythroughView) => t.game.references.map((x) => `${x.title ? `${x.title} (${x.url})` : x.url}, trust ${x.trust}`).join("; ");
const WEIGH =
  "When pages you find disagree, the one on the site of the more trusted reference wins; present anything from a low reference (a forum, a Steam discussion, one person's video) as one person's claim, not as fact.";
const WEIGH_SHORT = "a page on a low reference's site is one person's claim";

function lookupNext(t: PlaythroughView): string {
  const where = referencesByTrust(t);
  return where
    ? `If the player wants to know more than Gamepanion holds, look it up yourself with your web tools, on the references for ${t.game.title}, by trust: ${where}. ${WEIGH} Only about what they have found. File the facts in your own words, never the page's text, with the page as the item's or entry's source: correct (item, sources) or record (items with sources). If a reference refuses you, say so and suggest another.`
    : `Gamepanion has no references for ${t.game.title} yet. If the player wants to know more than Gamepanion holds, suggest a site you know for this game (an official guide or wiki first), look it up there with your web tools, and ask whether to keep it as a reference (record references, or correct the game's references, with its trust: high for an official guide or wiki, medium for a guide site, low for a forum or Steam discussion). Only about what they have found; file the facts in your own words with the page as the item's or entry's source.`;
}

// Several entries the player's words could mean (ADR 0022): never a pick, a question.
const askWhich = (name: string, candidates: Candidate[]) =>
  `Nothing is called ${name} exactly, and several could be meant: ${candidates.map((c) => c.name).join("; ")}. Ask the player which one they mean, then call again with that name. Don't pick one yourself.`;

function itemNext(
  t: PlaythroughView | null,
  name: string | undefined,
  items: ItemView[],
  reveal: SpoilerLevel,
  more = false,
  candidates: Candidate[] = [],
): Next {
  if (!t) return ["The player has no such playthrough yet. Ask what they are playing."];
  const next: Next = [];
  if (name && candidates.length > 1) next.push(askWhich(name, candidates));
  else if (name && !items.length)
    next.push(
      `The player hasn't filed an item called ${name} in ${t.game.title} ${t.label}. If they just found it, file it with record (items). Don't describe it from your own knowledge of the game unless they ask.`,
    );
  else
    next.push(
      "Compare with the build using these numbers, the verdicts and what the player tells you or a screenshot shows. Where your verdict draws on knowledge of the game, say so and where it comes from. A new or changed verdict goes in with correct (item, by id).",
      lookupNext(t),
    );
  if (more) next.push(offerMore(t));
  if (beyond(t, reveal) && items.some((i) => i.spoiler !== "none" || i.background.some((l) => l.spoiler !== "none")))
    next.push("Some items or lines here are marked as spoilers: the player asked for them; warn once before naming one.");
  return next;
}

// ---- codex ----------------------------------------------------------------------------------------------------------------------

const CodexLookupJson = z.object({
  playthrough: PlaythroughShortJson.nullable(),
  reveal: Spoiler.describe("What this call was allowed to show"),
  detail: z.boolean().describe("Whether entries are whole; false: a short list, call again with a name for one entry"),
  entries: z
    .array(z.union([CodexJson, CodexRowJson]))
    .describe("Bosses, then enemies, NPCs and places; what is still in the way first; in short when there are many"),
  tags: z
    .array(z.object({ id: z.string(), name: z.string(), count: z.number() }))
    .describe("The tags in use in this playthrough, most used first: reuse them when you file tags"),
  build: z.object({ plan: PlanJson.nullable(), current: SnapshotJson.nullable().describe("The latest snapshot") }),
  equipped: z.array(ItemDetailJson).describe("What the player has equipped now"),
  candidates: CandidatesJson,
});

function codexNext(
  t: PlaythroughView | null,
  name: string | undefined,
  entries: CodexView[],
  reveal: SpoilerLevel,
  more = false,
  candidates: Candidate[] = [],
): Next {
  if (!t) return ["The player has no such playthrough yet. Ask what they are playing."];
  if (name && candidates.length > 1) return [askWhich(name, candidates)];
  if (name && !entries.length)
    return [
      `The player hasn't filed ${name} in the codex of ${t.game.title} ${t.label}. If they just met it, file it with record (codex, with its kind). Don't describe it from your own knowledge unless they ask.`,
    ];
  const next: Next = [
    "Answer from these entries: weaknesses, the strategy, the player's own items that work on it, best first (say when they have none left), and those to leave at home. Weigh it against the build and what is equipped.",
  ];
  const bare = entries.filter((e) => (e.kind === "boss" || e.kind === "enemy") && !e.weaknesses.length && !e.strategy);
  if (bare.length)
    next.push(
      `Nothing is known yet about how to beat ${bare.map((e) => e.name).join(", ")}. ${lookupNext(t).replace("If the player wants to know more than Gamepanion holds, look", "If the player wants help, look")} File weaknesses and the strategy with record (codex, by id), marked hint when they give away more than the player has seen.`,
    );
  else next.push(lookupNext(t));
  if (more) next.push(offerMore(t));
  if (beyond(t, reveal) && entries.some((e) => e.spoiler !== "none" || e.background.some((l) => l.spoiler !== "none")))
    next.push("Some entries or lines here are marked as spoilers: the player asked for them; warn once before naming one.");
  return next;
}

// ---- correct --------------------------------------------------------------------------------------------------------------------

const CorrectedJson = z.object({
  changes: z.array(
    z.object({
      what: z.enum(TARGETS),
      id: z.string(),
      name: z.string().describe("What it is called now: a title, a name or a day"),
      changed: z.array(z.string()).describe("The fields that were set"),
      removed: z.boolean(),
      mergedInto: z.object({ id: z.string(), name: z.string() }).nullable(),
      url: Url.nullable().describe("Its page in the web app, or its playthrough's; null when the playthrough or game went with it"),
    }),
  ),
});

function correctNext(cs: Corrected[], changes: { what: string; background?: string }[] = []): Next {
  const next: Next = [`Read back what changed, in a sentence per change, with its link: ${cs.map(describe).join("; ")}.`];
  // Raising background doesn't fill in what was filed before on its own (ADR 0016): Claude offers it.
  if (changes.some((c) => c.what === "playthrough" && c.background && c.background !== "none"))
    next.push(
      "The player's background setting is up: from now on, add background after each session as record's guidance says. Offer once to add it for what is already filed too; only on a yes look things up for its items, codex entries and quests, and file them with correct (addBackground).",
    );
  if (cs.some((c) => c.removed && !c.mergedInto))
    next.push("A removal can't be undone. If one was a mistake, tell the player at once and file it again with record from what they say.");
  const done = cs.filter((c) => c.what === "quest" && c.changed.includes("status"));
  if (done.length) next.push("If a quest's new status is a guess, ask the player before you go on.");
  return next;
}

const describe = (c: Corrected) =>
  c.mergedInto
    ? `quest ${c.name} merged into ${c.mergedInto.name}`
    : c.removed
      ? `${c.what} ${c.name} removed${c.what === "game" || c.what === "playthrough" ? " with everything filed in it" : ""}`
      : `${c.what} ${c.name}: ${c.changed.join(", ")}`;

// ---- missed ---------------------------------------------------------------------------------------------------------------------

const MissedJson = z.object({
  playthrough: PlaythroughShortJson.nullable(),
  reveal: z.enum(["hint", "full"]),
  hidden: z
    .array(QuestJson.extend({ hidden: z.array(EntryJson).describe("Only the entries above none") }))
    .describe("Open quests with hints or spoilers filed for them"),
  hiddenItems: z.array(ItemDetailJson).describe("Items marked as hints or spoilers"),
  leftBehind: z.array(QuestJson).describe(`Open quests the player hasn't touched in the last ${STALE_AFTER} sessions: their own words, no spoilers`),
});

function missedNext(m: Missed): Next {
  if (!m.playthrough) return ["The player has no such playthrough yet. Ask what they are playing."];
  const next: Next = [];
  const t = m.playthrough;
  if (m.leftBehind.length)
    next.push(
      `Threads left behind, in the player's own words (no spoilers): ${m.leftBehind.map((q) => q.name).join(", ")}. Name these first, with their links.`,
    );
  if (m.hidden.length || m.hiddenItems.length)
    next.push(
      `The rest gives away more than the player found (${m.reveal === "hint" ? "hints" : "hints and full spoilers"}). Read out only what they asked about, one quest at a time, and stop when they say so.`,
    );
  if (!m.leftBehind.length && !m.hidden.length && !m.hiddenItems.length)
    next.push(`Gamepanion has nothing hidden or left behind in ${t.game.title} ${t.label}. Tell the player.`);
  next.push(
    `Gamepanion knows only the player's own log, not the game. If they want more, you may answer from your own knowledge, as they asked for ${m.reveal === "hint" ? "hints" : "spoilers"}: say it is your knowledge, not their log, and stay at that level (a hint names a place or a person, never an outcome). File it only if they ask, marked ${m.reveal}.`,
  );
  return next;
}

// ---- The table ------------------------------------------------------------------------------------------------------------------

export const TOOLS: Tool[] = [
  tool({
    name: "record",
    description:
      "File one play session: the player's words verbatim as transcript, then what was learned from it, split into quests (with log entries, next steps and decisions), a stat snapshot, the build plan with its goals, the character, the codex (bosses, enemies, NPCs and places, with weaknesses and strategies), the inventory (items with counts, numbers and what they are good or bad against, in the game's inventory groups) and to-dos (errands that are neither quest nor goal, added and ticked off as the player says). Before filing, call briefing for the playthrough and reuse the ids of quests and items that are already there. Ask the player when you aren't sure which quest they mean, whether they finished something or only started it, or which choice they made: never file a guess. Where the instance sells subscriptions, a free player files into one game; a second, or a frozen one, is refused with a link to subscribe for you to give them.",
    input: RecordInput,
    output: RecordedJson,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    handler: async (p, args) => {
      const r = await record(p, args);
      // For each quest, item or codex entry this record started, the ones already there its name resembles.
      const fresh = [
        ...r.quests.filter((x) => x.created).map((x) => ({ ...x, kind: "quest" as const })),
        ...r.codex.filter((x) => x.created).map((x) => ({ ...x, kind: "codex" as const })),
      ];
      const created = fresh.map((x) => x.id);
      const similar = new Map(
        await Promise.all(
          fresh.map(async (x) => [x.id, await search(p, r.playthrough.id, x.name, { kinds: [x.kind], reveal: "none", except: created, limit: 3 })] as const),
        ),
      );
      const body = {
        sessionId: r.sessionId,
        url: r.url,
        playthrough: playthroughJson(r.playthrough),
        quests: r.quests,
        items: r.items,
        newItemKinds: r.newItemKinds.map((k) => k.key),
        newTags: r.newTags,
        stats: r.stats && { id: r.stats.id, level: r.stats.level, newNames: r.stats.newNames.map((n) => n.key) },
        build: r.build,
        goals: r.goals,
        codex: r.codex,
        reached: r.reached,
        carried: r.carried,
        todos: r.todos,
        carriedTodos: r.carriedTodos,
      };
      return ok(RecordedJson, body, recordNext(r, similar));
    },
  }),
  tool({
    name: "briefing",
    description:
      'Where the player was: for one playthrough, the last session, the open quests with their next steps, the open to-dos, the current build and what is equipped. Call it when the player picks a game up again ("where was I?") and before record. It shows only as much as the player\'s spoiler setting for the playthrough.',
    input: z.object(PlaythroughRefInput),
    output: BriefingJson,
    annotations: { readOnlyHint: true },
    handler: async (p, args) => {
      const b = await briefing(p, args);
      const more = b.playthrough ? await moreAbove(p, b.playthrough.id, b.playthrough.settings.spoilers, ["quest", "item", "codex"]) : false;
      const body = {
        ...b,
        openQuests: b.openQuests.map((q) => ({ ...questJson(q), lastLog: q.entries.findLast((e) => e.kind === "log") ?? null })),
        build: { ...b.build, goals: b.build.goals.map(goalJson) },
        equipped: b.equipped,
        bosses: b.bosses,
        tags: b.playthrough ? await tagsInPlaythrough(p, b.playthrough.id) : [],
      };
      const next = briefingNext(b, more);
      if (b.playthrough && (await isFrozen(p, b.playthrough.game.id)))
        next.push(
          "This game is frozen (the subscription ended); reading works, filing doesn't. Mention it once if the player starts telling you about a session.",
        );
      return ok(BriefingJson, body, next);
    },
  }),
  tool({
    name: "open_threads",
    description:
      "The quests the player started and hasn't finished, with their log: the latest steps and every choice made (with quest, one quest's whole log), and their open to-dos. Call it for \"what is still open?\" or before the player goes back to an area. It shows as much as the player's spoiler setting; reveal goes higher only when the player asked just now.",
    input: z.object({
      ...PlaythroughRefInput,
      quest: z.string().optional().describe("One quest, by id or (part of) its name: its whole log"),
      reveal: Spoiler.optional().describe("Default: the player's spoiler setting. Higher only when the player asked for hints or spoilers just now"),
    }),
    output: ThreadsJson,
    annotations: { readOnlyHint: true },
    handler: async (p, { reveal: asked, quest, ...ref }) => {
      const t = await findPlaythrough(p, ref);
      const reveal = revealFor(t, asked);
      const all = t ? await questsOf(p, t.id, { statuses: OPEN_STATUSES, reveal }) : [];
      const words = quest?.toLowerCase();
      const quests = words ? all.filter((q) => q.id === quest || [q.name, q.localName].some((n) => n?.toLowerCase().includes(words))) : all;
      const ordered = [...quests.filter((q) => q.status === "open"), ...quests.filter((q) => q.status === "blocked")];
      const listed = quest ? ordered.map((q) => ({ ...q, earlier: 0 })) : ordered.map(recentLog);
      const more = t ? await moreAbove(p, t.id, reveal, ["quest"]) : false;
      const todos = t ? await todosOf(p, t.id, { statuses: ["open"], reveal }) : [];
      const mine = todos.filter((x) => !x.suggested);
      return ok(
        ThreadsJson,
        { playthrough: t, reveal, quests: listed, todos: mine, suggestedTodos: todos.filter((x) => x.suggested) },
        quest && !ordered.length
          ? [
              `No open quest of ${t?.game.title ?? "this game"} matches ${quest}. Call open_threads without quest to see them all, or ask the player which one they mean.`,
            ]
          : threadsNext(
              t,
              reveal,
              ordered,
              more,
              mine.length,
              listed.filter((q) => q.earlier > 0),
            ),
      );
    },
  }),
  tool({
    name: "item",
    description:
      "Look up the player's items: one by name (part of it is enough, in English or the game's language), or all of them without a name (more than five come as a short list: name, kind, count, verdict; ask by name for the rest), with the build plan, the latest stats and what is equipped, to compare a new find with. Call it when the player asks about an item they have or whether a new one fits their build.",
    input: z.object({
      ...PlaythroughRefInput,
      name: z.string().optional().describe("The item's name, or part of it"),
      tag: z.string().optional().describe('Only items that carry this tag ("what do I have against fire?")'),
      reveal: Spoiler.optional().describe("Default: the player's spoiler setting. Higher only when the player asked for spoilers just now"),
    }),
    output: ItemLookupJson,
    annotations: { readOnlyHint: true },
    handler: async (p, { reveal: asked, name, tag, ...ref }) => {
      const t = await findPlaythrough(p, ref);
      const reveal = revealFor(t, asked);
      if (!t)
        return ok(
          ItemLookupJson,
          { playthrough: null, reveal, detail: true, items: [], tags: [], build: { plan: null, goals: [], current: null }, equipped: [], candidates: [] },
          itemNext(t, name, [], reveal),
        );
      const [found, build, equipped, tags] = await Promise.all([
        itemsOf(p, t.id, { name, tag, reveal }),
        buildOf(p, t.id, 1),
        itemsOf(p, t.id, { equippedOnly: true, reveal: t.settings.spoilers }),
        tagsInPlaythrough(p, t.id),
      ]);
      // No name contains the player's words: what full-text search finds (ADR 0022); one is used, several are asked about.
      const candidates = name && !found.length ? await search(p, t.id, name, { kinds: ["item"], reveal }) : [];
      const items = candidates.length === 1 ? (await itemsOf(p, t.id, { tag, reveal })).filter((i) => i.id === candidates[0].id) : found;
      const detail = !!name || items.length <= DETAIL_UP_TO;
      const body = {
        playthrough: t,
        reveal,
        detail,
        items: detail ? items : items.map((i) => row(ItemRowJson, i)),
        tags,
        build: { plan: build.plan, goals: build.goals.map(goalJson), current: build.snapshots[0] ?? null },
        equipped,
        candidates: candidates.length > 1 ? candidates : [],
      };
      const next = itemNext(t, name, items, reveal, await moreAbove(p, t.id, reveal, ["item"]), candidates);
      return ok(ItemLookupJson, body, detail ? next : [ROWS_NEXT("item"), ...next]);
    },
  }),
  tool({
    name: "codex",
    description:
      'The bosses, enemies, NPCs and places the player met in a playthrough: one by name (part of it is enough), or all of one kind (more than five come as a short list with their weaknesses and resistances; ask by name for the rest), with weaknesses, resistances, the strategy, and the player\'s own items that are good or bad against it, with how many they have. Call it for "how do I beat this boss?", "what is this enemy weak to?", "what did that NPC want?".',
    input: z.object({
      ...PlaythroughRefInput,
      name: z.string().optional().describe("The entry's name, or part of it"),
      kind: z.enum(CODEX_KINDS).optional().describe("Only bosses, enemies, NPCs or places"),
      tag: z.string().optional().describe("Only entries that carry this tag"),
      reveal: Spoiler.optional().describe("Default: the player's spoiler setting. Higher only when the player asked for hints or spoilers just now"),
    }),
    output: CodexLookupJson,
    annotations: { readOnlyHint: true },
    handler: async (p, { reveal: asked, name, kind, tag, ...ref }) => {
      const t = await findPlaythrough(p, ref);
      const reveal = revealFor(t, asked);
      if (!t)
        return ok(
          CodexLookupJson,
          { playthrough: null, reveal, detail: true, entries: [], tags: [], build: { plan: null, current: null }, equipped: [], candidates: [] },
          codexNext(t, name, [], reveal),
        );
      const [found, build, equipped, tags] = await Promise.all([
        codexOf(p, t.id, { name, kind, tag, reveal }),
        buildOf(p, t.id, 1),
        itemsOf(p, t.id, { equippedOnly: true, reveal: t.settings.spoilers }),
        tagsInPlaythrough(p, t.id),
      ]);
      const candidates = name && !found.length ? await search(p, t.id, name, { kinds: ["codex"], reveal }) : [];
      const entries = candidates.length === 1 ? (await codexOf(p, t.id, { kind, tag, reveal })).filter((e) => e.id === candidates[0].id) : found;
      const detail = !!name || entries.length <= DETAIL_UP_TO;
      const body = {
        playthrough: t,
        reveal,
        detail,
        entries: detail ? entries : entries.map((e) => row(CodexRowJson, e)),
        tags,
        build: { plan: build.plan, current: build.snapshots[0] ?? null },
        equipped,
        candidates: candidates.length > 1 ? candidates : [],
      };
      const next = codexNext(t, name, entries, reveal, await moreAbove(p, t.id, reveal, ["codex"]), candidates);
      return ok(CodexLookupJson, body, detail ? next : [ROWS_NEXT("codex"), ...next]);
    },
  }),
  tool({
    name: "correct",
    description:
      "Fix or remove what was filed: a game's title or inventory groups, a playthrough's label, status or character, a session's day, a quest's name or status, a log entry, a stat snapshot, an item (its count, numbers and what it is good or bad against), a goal, a codex entry (a boss, enemy, NPC or place), the tags of an item, codex entry or quest, a tag itself (rename it, merge it into another, remove it: only when the player asked), a to-do (its words, what it is about, done or dropped, taking a suggested one, or removing it). Each change names one row by what and id and sets some of its fields, or removes it. Only what the player said is wrong; never merge two quests (mergeInto) without asking them first.",
    input: z.object({ changes: z.array(ChangeInput).min(1).max(50) }),
    output: CorrectedJson,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    handler: async (p, { changes }) => {
      const cs = await correct(p, changes);
      return ok(CorrectedJson, { changes: cs }, correctNext(cs, changes));
    },
  }),
  tool({
    name: "chat_key",
    description:
      "The page where the player stores their own Anthropic API key for Gamepanion's in-app chat. Call it when the player wants the in-app chat to run on their own key, or the chat said their key was refused. It returns only the link: the key is pasted there, never into this chat.",
    input: z.object({}),
    output: z.object({ url: Url.describe("The account page's key section"), keyStorage: z.boolean().describe("Whether this instance stores players' keys") }),
    annotations: { readOnlyHint: true },
    handler: async () => {
      const on = keyStorageEnabled();
      return ok(
        z.object({ url: Url, keyStorage: z.boolean() }),
        { url: accountKeyPath(), keyStorage: on },
        on
          ? [
              `Give the player this link, ${inText(accountKeyPath())}, and tell them to paste their Anthropic API key there, on the account page.`,
              "Never ask for the key in this chat and never repeat one they paste here: if they do, tell them to remove it from the conversation and paste it on the page instead.",
              "A claude.ai subscription has no API key: they need an account with prepaid credits at console.anthropic.com.",
            ]
          : ["This Gamepanion instance doesn't store players' keys; its in-app chat runs on the instance's own key, if it has one. Tell the player."],
      );
    },
  }),
  tool({
    name: "missed",
    description:
      'What the player may have missed in a playthrough: open quests they left behind, and the hints and spoilers filed for them that other reads leave out. Only when the player asks ("did I miss anything?"), and only after you warned them that the answer may give things away and they still want it. Never on your own, never in a briefing.',
    input: z.object({
      ...PlaythroughRefInput,
      reveal: z.enum(["hint", "full"]).describe("What the player agreed to: hint (places and people, no outcomes) or full (everything)"),
    }),
    output: MissedJson,
    annotations: { readOnlyHint: true },
    handler: async (p, { reveal, ...ref }) => {
      const m = await missed(p, ref, reveal);
      return ok(MissedJson, m, missedNext(m));
    },
  }),
  tool({
    name: "export",
    description:
      "The link where the player downloads everything they filed in Gamepanion as one JSON file: games, playthroughs, sessions with their transcripts, quests, items, builds, codex, notes, tags and to-dos. Call it when the player asks for their data, an export or a backup. It returns only the link: the file itself never goes through this chat.",
    input: z.object({}),
    output: z.object({ url: Url.describe("The download, for the browser the player is signed in with") }),
    annotations: { readOnlyHint: true },
    handler: async () =>
      ok(z.object({ url: Url }), { url: accountExportPath() }, [
        `Give the player this link, ${inText(accountExportPath())}: it downloads the file in the browser they are signed in with (they sign in first if not). The account page, ${inText(accountDataPath())}, has the same button.`,
        "The file holds spoilers they may not have asked to see; if they share it with you, don't read it out.",
      ]),
  }),
  tool({
    name: "about",
    description:
      "This Gamepanion instance's own pages: its terms, privacy policy, imprint, pricing (with the plans and prices it sells) and the licenses of the software. Call it when the player asks about them: whether they can cancel, what happens to their data, who runs the instance, what it costs, what Gamepanion is built from. Answer only from what it returns.",
    input: z.object({
      page: z.enum(ABOUT_PAGES).describe("Which page"),
      language: z.enum(["en", "de"]).optional().describe("The player's language; a page the operator has only in English comes in English. Default en"),
    }),
    output: AboutJson,
    annotations: { readOnlyHint: true },
    handler: async (_p, { page, language = "en" }) => {
      if (page === "licenses") {
        const packages = thirdPartyLicenses.map((x) => ({ name: x.name, version: x.version, license: x.license }));
        return ok(AboutJson, { page, url: LICENSES_URL, text: null, own: OWN_LICENSE, packages, plans: [] }, [
          `Gamepanion itself is ${OWN_LICENSE.license}; its source is at ${OWN_LICENSE.source}. Name the packages the player asks about with their licenses; the full license texts are on ${LICENSES_URL}.`,
        ]);
      }
      const text = await readOperatorPage(page, language);
      const plans = page === "pricing" ? (await pricingPlans()).plans : [];
      const url = page === "pricing" ? (plans.length ? subscribePath() : null) : text ? aboutPath(page as "imprint" | "privacy" | "terms") : null;
      if (!text && !plans.length)
        return ok(AboutJson, { page, url: null, text: null, own: null, packages: [], plans }, [
          `This instance has no ${page} page. Tell the player so; don't fill in what such a page usually says.`,
        ]);
      return ok(AboutJson, { page, url, text, own: null, packages: [], plans }, [
        "Answer from this text alone and quote the sentence you rely on; don't add what such pages usually say, and say when it doesn't cover the question.",
        ...(plans.length ? ["Prices are in minor units (499 EUR is 4.99 €); say whether tax is included."] : []),
        ...(url ? [`Give the player the page, ${inText(url)}.`] : []),
        "It is the operator's text, not legal advice: for a dispute, point to the operator's contact in the imprint.",
      ]);
    },
  }),
  tool({
    name: "report",
    description:
      "A link to report a problem with Gamepanion, or to suggest an idea, to its makers. Call it when the player says something in Gamepanion is broken, behaves oddly or is missing, and wants to tell someone. Write the title and the text from what they told you; the link opens a form filled in with them, which the player checks and sends themselves. Nothing is sent from here. Not for a mistake in what was filed (that is correct) or a question about the game.",
    input: z.object({
      kind: z.enum(REPORT_KINDS).optional().describe("bug (something is broken or wrong) or idea (something to add or change). Default bug"),
      title: z.string().max(200).optional().describe("A short title, in English"),
      body: z
        .string()
        .max(4000)
        .optional()
        .describe("In English: what happened, what the player expected and how to get there, or for an idea what and why. Without it, a blank form"),
    }),
    output: ReportJson,
    annotations: { readOnlyHint: true },
    handler: async (_p, { kind = "bug", title, body }) => {
      const github = githubIssueUrl(kind, title, body);
      const keepOut =
        "Before you give a link, check that the text holds nothing private (their email, their transcripts, anything about them) and no spoilers from their log; leave those out.";
      if (!reportEndpoint())
        return ok(ReportJson, { url: github, github }, [
          `Give the player this link: ${github}. It opens a new issue on Gamepanion's GitHub with what you wrote; they read it, change what they like and send it with their GitHub account (they need one).`,
          `The issue is public. ${keepOut}`,
        ]);
      const url = reportUrl(kind, title, body);
      return ok(ReportJson, { url, github }, [
        `Give the player the report page, ${inText(url)}: it opens filled in with what you wrote; they read it, change what they like, may add their email for an answer, and send it. No GitHub account needed; it goes to the instance's operator.`,
        `Only if they have a GitHub account and would rather, a public issue there: ${github}.`,
        keepOut,
      ]);
    },
  }),
  tool({
    name: "subscription",
    description:
      "The player's Gamepanion subscription, and the way to Creem, where it is bought and managed. Without arguments: whether they subscribe, which plan and until when, and a link to their own Creem customer portal (see, change or cancel it), or to the plans when they never bought. With plan and period: a link straight to Creem's checkout for that plan. Paying and cancelling happen on Creem's pages, never in this chat.",
    input: z.object({
      plan: z.enum(["standard", "hostedAi"]).optional().describe("To buy: standard (every game) or hostedAi (also the in-app chat on Gamepanion's AI)"),
      period: z.enum(["month", "year"]).optional().describe("To buy: billed monthly or yearly; with plan"),
    }),
    output: SubscriptionJson,
    annotations: { readOnlyHint: true },
    handler: async (p, { plan, period }) => {
      if ((plan === undefined) !== (period === undefined)) throw new InvalidInputError("plan and period go together: give both to buy, or neither");
      const sub = await subscriptionOf(p);
      const plans = sub.sold
        ? (await pricingPlans()).plans.map((x) => ({ plan: x.tier, period: x.period, name: x.name, amount: x.amount, currency: x.currency }))
        : [];
      const base = {
        sold: sub.sold,
        free: sub.free,
        subscribed: sub.subscribed,
        plan: sub.subscribed ? (sub.hostedAi ? "hostedAi" : "standard") : null,
        validUntil: sub.validUntil ? new Date(sub.validUntil).toISOString().slice(0, 10) : null,
        renews: sub.subscribed && sub.renews,
        plans,
      } as const;
      if (!sub.sold)
        return ok(SubscriptionJson, { ...base, url: null }, [
          "This Gamepanion instance sells nothing: every game and feature is open to every player. Tell the player there is nothing to buy.",
        ]);
      if (sub.free && !sub.subscribed && !plan)
        return ok(SubscriptionJson, { ...base, url: null }, [
          "The operator gave this player every game and the chat on Gamepanion's AI for free. Tell them they need no subscription and there is nothing to buy.",
        ]);
      const never = "Never ask for card or payment details in this chat: paying happens only on Creem's page.";
      if (plan && period) {
        const { url } = await startCheckout(p, period, plan);
        return ok(SubscriptionJson, { ...base, url }, [
          `Give the player this link to Creem's checkout for ${plan === "hostedAi" ? "the subscription with Gamepanion's AI" : "the subscription"}, billed ${period === "year" ? "yearly" : "monthly"}: ${url}`,
          never,
          "The subscription starts once Creem confirms the payment, usually within seconds; call subscription again to check, then carry on with what they wanted (a second game files once it has started).",
        ]);
      }
      const portal = sub.portal ? await portalFor(p) : null;
      const url = portal ?? `${siteUrl()}${subscribePath()}`;
      return ok(SubscriptionJson, { ...base, url }, [
        sub.subscribed
          ? `Tell the player their plan and until when it is paid (validUntil), and whether it renews then or, cancelled, ends. To see, change or cancel it, give them their Creem customer portal: ${url}. Cancelling keeps it to the end of the paid period.`
          : `The player has no subscription. Tell them what the plans give and cost (amounts are in minor units, 499 is 4.99), with the plans page: ${url}. When they choose one, call subscription again with its plan and period for a link straight to the checkout.`,
        never,
      ]);
    },
  }),
];

export const toolByName = (name: string): Tool | undefined => TOOLS.find((t) => t.name === name);
