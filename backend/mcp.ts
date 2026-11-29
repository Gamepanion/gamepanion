// The MCP endpoint: POST /mcp, the tools of tools.ts. Sesamcp answers it (ADR 0029): every call carries the player's own access token
// (signature, issuer, audience /mcp, expiry, and that they still allow the client), and every tool acts as that player: what they see is
// decided in the domain (spoilers.ts), never by Claude.
import { defineTool, mcpRoute as answer, refuse, type McpContext } from "sesamcp/mcp";
import { auth, type Auth } from "./auth/auth";
import { emailOf } from "./auth/session";
import { config } from "./config";
import { GamepanionError } from "./errors";
import { logger } from "./log";
import { TOOLS, type Tool } from "./tools";
import { absoluteUrls, jwksUrl } from "./urls";
import { withoutEmpty } from "./compact";

const log = logger("mcp");

export const INSTRUCTIONS = `Gamepanion keeps track of where the player is in the games they play: the quests they started, their build and the items they found. They tell you while they play; you file it with record, one play session at a time, their words verbatim as the transcript. When they pick a game up again ("where was I?"), give them the briefing; for "what is still open?", open_threads; for an item they have, or whether a new one fits their build, item. When they say something filed is wrong, fix it with correct.
Tags cut across a game's groups (fire on a sword, a resistance pot and a boss): file them on items, codex entries and quests when they help the player find things again. Reuse the tags briefing, item and codex list; make a new one only for an idea none of them covers, one tag per idea.
Each playthrough has two settings the player chose, and you follow them without exception: spoilers (none, hint or full) is what you may show without asking, and the reads already give you that much; background (none, light, useful or everything) is how much you add on your own after filing, as record's guidance says. Above the spoiler setting you never spoil on your own: say only what Gamepanion returns, never add quest steps, places, bosses, items or outcomes from your own knowledge, and never hint at what the player hasn't found. When guidance says there is more, you may offer it once; only after a yes ask again with reveal, and warn before you read it out. A player who wants other settings changes them on the playthrough's Settings tab (guidance links it) or tells you (correct, playthrough). "Did I miss anything?" is missed: warn first that the answer may give things away, and ask whether they want hints or full spoilers.
File only what the player said happened, and ask when you aren't sure: which quest they mean, whether they finished something or only started it, which choice they made. A screenshot they share reaches you but no tool: write what it shows (stats, an item's numbers) into the transcript and the fields of record.
Gamepanion never searches the web: when the player wants to know more about something they found, you look it up with your own tools, on the sites they keep as the game's references (the more trusted one wins when pages disagree), and file the facts with the link (guidance says where).
Keep the game's own names: a German stat or quest name goes into localName next to the English one.
Every tool result carries guidance: what to do now, worked out from what the call did. Follow it before you answer. Every playthrough, session, quest and item comes with a url in the web app (a long list of items or codex entries comes in short, without them: look one up by name for its link); give the player the link when they may want to look. Fields with nothing in them are left out.`;

// GamepanionErrors are refusals the model can read; any other throw is logged here, and Sesamcp tells the client "internal error". A
// result's links are made absolute against the public URL.
const served = (t: Tool) =>
  defineTool({
    name: t.name,
    description: t.description,
    input: t.input,
    output: t.body,
    annotations: t.annotations,
    async handle(input, who) {
      try {
        return absoluteUrls(config.publicUrl(), await t.run({ id: who.person }, input));
      } catch (err) {
        if (err instanceof GamepanionError) return refuse(err.message);
        log.error({ err }, "tool failed");
        throw err;
      }
    },
  });

// One per Better Auth instance: Sesamcp keeps its MCP handler with it.
const contexts = new WeakMap<Auth, McpContext>();
function contextOf(a: Auth): McpContext {
  let ctx = contexts.get(a);
  if (!ctx) {
    ctx = {
      auth: a,
      signIn: { baseUrl: config.publicUrl(), jwksUrl: jwksUrl() },
      // A token for a player who has been deleted since: the client has to sign in again.
      person: async (id) => {
        const email = await emailOf(id);
        return email === null ? null : { id, email };
      },
      tools: TOOLS.map(served),
      serverInfo: { name: "gamepanion", version: "0.1.0" },
      instructions: INSTRUCTIONS,
      log: (line) => log.error(line),
      // What Claude reads: the result without its empty fields (compact.ts).
      text: (r) => JSON.stringify(withoutEmpty(r)),
      // A session's transcript holds at most 200,000 characters.
      maxBytes: 2 * 1024 * 1024,
    };
    contexts.set(a, ctx);
  }
  return ctx;
}

export const mcpRoute = async (req: Request): Promise<Response> => answer(req, contextOf(await auth()));
