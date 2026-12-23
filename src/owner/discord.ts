import {
  ButtonStyle,
  Client,
  ComponentType,
  GatewayDispatchEvents,
  GatewayIntentBits,
  InteractionType,
  MessageFlags,
  RESTJSONErrorCodes,
  ThreadAutoArchiveDuration,
  type APIActionRowComponent,
  type APIButtonComponent,
} from "@discordjs/core";
import { DiscordAPIError, REST } from "@discordjs/rest";
import { WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import { clean } from "./links";
import type { Post, Store } from "../store";
import { notices } from "./notices";

export interface Message {
  content: string;
  flags: number;
  allowed_mentions: { parse: [] };
  components?: APIActionRowComponent<APIButtonComponent>[];
}

export interface DiscordApi {
  // Opens a thread named name on a message in the channel. Discord gives the
  // thread the message's ID.
  openThread(channelId: string, messageId: string, name: string): Promise<string>;
  // Returns the message's ID.
  send(channelId: string, message: Message): Promise<string>;
  // Shows the bot typing in the channel for 10 seconds, or until it sends.
  typing(channelId: string): Promise<void>;
  // Hides the thread from the channel's open thread list. Any new message in
  // it, the owner's or the bot's, unarchives it.
  archive(threadId: string): Promise<void>;
}

// Discord refused the request for good, so sending it again changes nothing.
export class Refused extends Error {}

// The channel, thread or starter message is gone, such as one the owner
// deleted.
export class UnknownChannel extends Error {}

const MAX_CHARS = 2_000;
const MAX_THREAD_NAME = 100;
// One typing call lasts 10 seconds, so a shorter interval leaves no gap.
const TYPING_EVERY_MS = 8_000;

// Embeds stay off, so Discord fetches no link the text keeps, and no mention in
// the text pings anyone.
function message(content: string): Message {
  return { content, flags: MessageFlags.SuppressEmbeds, allowed_mentions: { parse: [] } };
}

// The buttons of an approval request. Their IDs name the approval, which the
// store binds to its one action, so nothing about the action comes back from
// Discord.
function buttons(approvalId: number): APIActionRowComponent<APIButtonComponent>[] {
  const button = (style: ButtonStyle.Danger | ButtonStyle.Secondary, label: string, answer: string) =>
    ({ type: ComponentType.Button, style, label, custom_id: `${answer}:${approvalId}` }) as const;
  return [{ type: ComponentType.ActionRow, components: [button(ButtonStyle.Danger, notices.approve, "approve"), button(ButtonStyle.Secondary, notices.deny, "deny")] }];
}

// Splits at the last line break that fits, or mid-line when none does.
export function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_CHARS) {
    const cut = rest.lastIndexOf("\n", MAX_CHARS);
    const at = cut > 0 ? cut : MAX_CHARS;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, "");
  }
  // Discord refuses an empty message.
  return [...out, rest].filter(Boolean);
}

export interface OutboxDeps {
  store: Store;
  api: DiscordApi;
  channelId: string;
  linkHosts: ReadonlySet<string>;
}

// Sends the store's posts in order: a session's first post opens its thread,
// and a post without a session goes to the channel. A post stays queued until
// Discord takes or refuses it, so an outage delays posts and loses none.
export class Outbox {
  private busy = false;

  constructor(private d: OutboxDeps) {}

  async flush() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let post = this.d.store.nextPost(); post; post = this.d.store.nextPost()) {
        try {
          // An outage can outlast the wait, and its button would do nothing.
          if (post.approvalId !== null && !this.d.store.approvalOpen(post.approvalId)) {
            this.d.store.postDropped(post.id);
            continue;
          }
          await this.deliver(post);
          this.d.store.postSent(post.id);
          const ended = post.sessionId !== null && (this.d.store.firingCount(post.sessionId) === 0 || this.d.store.isClosed(post.sessionId));
          // An archived thread hides the request while the turn waits for it.
          if (ended && post.approvalId === null) await this.archive(post.sessionId!);
        } catch (e) {
          console.error(JSON.stringify({ msg: "discord post failed", postId: post.id, error: String(e) }));
          // A lost thread is replaced by a new one. A lost channel is a
          // configuration error, retried like an outage.
          const thread = post.sessionId !== null && this.d.store.thread(post.sessionId);
          if (e instanceof UnknownChannel && thread) this.d.store.forgetThread(post.sessionId!);
          else if (e instanceof Refused) this.d.store.postDropped(post.id);
          // The next flush tries again, so posts keep their order.
          else return;
        }
      }
    } finally {
      this.busy = false;
    }
  }

  // A crash between a send and its record repeats that one message.
  private async deliver(post: Post) {
    const channel = post.sessionId === null ? this.d.channelId : await this.thread(post.sessionId);
    const parts = chunks(clean(post.text, this.d.linkHosts));
    for (let i = post.sentChunks; i < parts.length; i++) {
      const last = i === parts.length - 1;
      await this.d.api.send(channel, { ...message(parts[i]!), ...(last && post.approvalId !== null && { components: buttons(post.approvalId) }) });
      this.d.store.postProgress(post.id, i + 1);
    }
  }

  // A resolved group's or a closed session's thread drops out of the open
  // thread list. Archiving is
  // a courtesy, like typing, so a failed call is logged and ignored.
  private async archive(sessionId: number) {
    const threadId = this.d.store.thread(sessionId)?.threadId;
    if (!threadId) return;
    await this.d.api.archive(threadId).catch((e) =>
      console.error(JSON.stringify({ msg: "discord archive failed", sessionId, error: String(e) })),
    );
  }

  private async thread(sessionId: number): Promise<string> {
    const known = this.d.store.thread(sessionId);
    if (known?.threadId) return known.threadId;
    const { alertname, namespace } = this.d.store.groupKey(sessionId);
    // The title is model text, so it is cleaned like a post. A name is one line.
    const title = this.d.store.title(sessionId);
    const group = `${alertname} / ${namespace ?? "cluster"}`;
    const name = clean(title ? `${group}: ${title}` : group, this.d.linkHosts).replace(/\s+/g, " ").slice(0, MAX_THREAD_NAME);
    let starter = known?.starterId;
    if (!starter) {
      starter = await this.d.api.send(this.d.channelId, message(name));
      this.d.store.setStarter(sessionId, starter);
    }
    const thread = await this.d.api.openThread(this.d.channelId, starter, name);
    this.d.store.setThread(sessionId, thread);
    return thread;
  }
}

// Shows the bot typing in a thread while work runs, such as a turn, whose
// post the outbox then sends. Typing is a courtesy, so a failed call is
// ignored.
export async function whileTyping<T>(api: DiscordApi, channelId: string, work: () => Promise<T>, everyMs = TYPING_EVERY_MS): Promise<T> {
  const show = () => void api.typing(channelId).catch(() => {});
  show();
  const timer = setInterval(show, everyMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

export interface ReplyDeps {
  store: Store;
  ownerId: string;
  kick: () => void;
}

// Queues a turn for a message in an alert's thread. The owner's user ID is the
// only command source, so a message from anyone else, a bot included, does
// nothing.
export function onMessage(d: ReplyDeps, m: { channelId: string; authorId: string; content: string }) {
  if (m.authorId !== d.ownerId || !m.content.trim()) return;
  const sessionId = d.store.sessionForThread(m.channelId);
  if (sessionId === null) return;
  d.store.releaseThreats(sessionId);
  if (d.store.isClosed(sessionId)) {
    d.store.queuePost(sessionId, notices.replyToClosed);
    return;
  }
  d.store.addTurn(sessionId, `The owner replied in this alert's Discord thread:\n\n${m.content}`);
  d.kick();
}

export interface Press {
  userId: string | undefined;
  customId: string;
  // The text of the message that holds the button.
  content: string;
}

// Records the owner's button press and returns the text that replaces the
// request, or null for a press that is not the owner's, which does nothing.
export function onPress(d: Pick<ReplyDeps, "store" | "ownerId">, p: Press): string | null {
  const [, answer, id] = /^(approve|deny):(\d+)$/.exec(p.customId) ?? [];
  if (p.userId !== d.ownerId || !answer) return null;
  const approved = answer === "approve";
  const counted = d.store.decideApproval(Number(id), approved);
  return `${p.content}\n\n${!counted ? notices.approvalVoid : approved ? notices.approved : notices.denied}`;
}

// Wait between gateway connection attempts.
const GATEWAY_RETRY_MS = 30_000;

// Returns the REST calls the outbox makes and connects to the gateway in the
// background, retrying, so a Discord outage at start never holds back the
// webhook. Replies arrive over the gateway, so nothing outside the cluster
// connects in.
export function connect(
  token: string,
  onMessage: (m: { channelId: string; authorId: string; content: string }) => void,
  onPress: (p: Press) => string | null,
): DiscordApi {
  const rest = new REST({ version: "10" }).setToken(token);
  const gateway = new WebSocketManager({
    token,
    // Message Content is privileged: the bot's settings must enable it, or
    // replies arrive empty.
    intents: GatewayIntentBits.GuildMessages | GatewayIntentBits.MessageContent,
    rest,
  });
  const client = new Client({ rest, gateway });
  client.on(GatewayDispatchEvents.MessageCreate, ({ data }) =>
    onMessage({ channelId: data.channel_id, authorId: data.author.id, content: data.content }),
  );
  client.on(GatewayDispatchEvents.InteractionCreate, ({ data: i }) => {
    if (i.type !== InteractionType.MessageComponent) return;
    // A press in a server carries the member, and one in a direct message the user.
    const text = onPress({ userId: (i.member?.user ?? i.user)?.id, customId: i.data.custom_id, content: i.message.content });
    if (text === null) return;
    // The answer is stored by now, so a failed update only leaves the buttons.
    client.api.interactions
      .updateMessage(i.id, i.token, { ...message(text), components: [] })
      .catch((e) => console.error(JSON.stringify({ msg: "discord button update failed", error: String(e) })));
  });
  gateway.on(WebSocketShardEvents.Error, (e) => console.error(JSON.stringify({ msg: "discord gateway error", error: String(e) })));
  // Once connected, @discordjs/ws reconnects by itself.
  const open = (): Promise<void> =>
    gateway.connect().then(
      () => console.log(JSON.stringify({ msg: "discord gateway connected" })),
      (e) => {
        console.error(JSON.stringify({ msg: "discord gateway connect failed", error: String(e) }));
        // @discordjs/rest drops a token Discord rejects, so only a restart
        // with a new one helps. Posts wait in the store until then.
        if (e instanceof DiscordAPIError && e.status === 401) return;
        return Bun.sleep(GATEWAY_RETRY_MS).then(open);
      },
    );
  void open();

  const call = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof DiscordAPIError) {
        if (e.code === RESTJSONErrorCodes.UnknownChannel || e.code === RESTJSONErrorCodes.UnknownMessage) {
          throw new UnknownChannel(e.message);
        }
        // @discordjs/rest waits out a 429 itself.
        if (e.status >= 400 && e.status < 500) throw new Refused(e.message);
      }
      throw e;
    }
  };
  return {
    openThread: (channelId, messageId, name) =>
      call(async () => {
        try {
          // A group whose resolve never arrives drops out after 3 quiet days.
          const body = { name, auto_archive_duration: ThreadAutoArchiveDuration.ThreeDays };
          return (await client.api.channels.createThread(channelId, body, messageId)).id;
        } catch (e) {
          // An earlier attempt opened it, and the process died before
          // recording it.
          if (e instanceof DiscordAPIError && e.code === RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage) return messageId;
          throw e;
        }
      }),
    send: (channelId, msg) => call(async () => (await client.api.channels.createMessage(channelId, msg)).id),
    typing: (channelId) => client.api.channels.showTyping(channelId),
    archive: async (threadId) => void (await client.api.channels.edit(threadId, { archived: true })),
  };
}
