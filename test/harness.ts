/** Runs the real Pi in RPC mode, with this extension and a scripted model. */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

export interface Request {
  model: string;
  /** Every message after the system prompt, as "role: text". */
  messages: string[];
  last: string;
  images: number;
}
export type Reply =
  string | { tool: string; args: Record<string, unknown> } | { wait: number } | { status: number };
export type Script = (request: Request) => Reply;

interface Dialog {
  title: string;
  options: string[];
}

type Content = string | { text?: string }[] | null;
const text = (content: Content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");

export class Pi {
  readonly root = mkdtempSync(join(tmpdir(), "pi-again-e2e-"));
  cwd = join(this.root, "project");
  readonly agentDir = join(this.root, "agent");
  readonly requests: Request[] = [];
  readonly dialogs: Dialog[] = [];
  readonly notices: string[] = [];
  readonly errors: string[] = [];
  /** The type of every event so far. */
  readonly events: string[] = [];
  contextWindow = 100_000;
  script: Script = () => "ok";
  /** Picks an option in each dialog. */
  answer: (dialog: Dialog) => string | undefined = ({ options }) => options[0];

  #server?: Server;
  #child?: ChildProcess;
  #pending = new Map<string, (event: Record<string, unknown>) => void>();
  #path = process.env.PATH;
  #next = 0;

  constructor() {
    mkdirSync(this.cwd);
    mkdirSync(this.agentDir);
    this.sh("git init -q -b main && git config user.name t && git config user.email t@example.com");
    this.write("app.txt", "original\n");
    this.write(".gitignore", ".env\n");
    this.write(".env", "KEY=old\n");
    this.sh("git add . && git commit -qm first");
  }

  sh(command: string): string {
    return execFileSync("sh", ["-c", command], { cwd: this.cwd, encoding: "utf8" }).trim();
  }
  write(path: string, content: string) {
    writeFileSync(join(this.cwd, path), content);
  }
  read(path: string): string | undefined {
    const full = join(this.cwd, path);
    return existsSync(full) ? readFileSync(full, "utf8").trim() : undefined;
  }

  /** Runs some lines of shell script before every Git command that Pi runs from now on. */
  beforeGit(script: string) {
    const bin = join(this.root, "bin");
    mkdirSync(bin);
    const git = `#!/bin/sh\n${script}\nPATH="\${PATH#*:}"\nexec git "$@"\n`;
    writeFileSync(join(bin, "git"), git, { mode: 0o755 });
    this.#path = `${bin}:${process.env.PATH}`;
  }

  async start(...args: string[]) {
    if (!this.#server) await this.#serve();
    await this.startWithout("-e", resolve("src/index.ts"), ...args);
  }

  /** Starts Pi without this extension. */
  async startWithout(...args: string[]) {
    const child = this.#spawn("--mode", "rpc", ...args);
    this.#child = child;
    child.stderr.on("data", (chunk) => this.errors.push(String(chunk)));
    createInterface({ input: child.stdout }).on("line", (line) => this.#receive(JSON.parse(line)));
    await this.send("get_state");
  }

  /** Runs one prompt in print mode, where nobody can answer a dialog. */
  async print(...args: string[]) {
    const child = this.#spawn("-e", resolve("src/index.ts"), ...args, "-p");
    child.stdin.end();
    child.stdout.resume();
    child.stderr.resume();
    await new Promise((done) => child.once("exit", done));
  }

  #spawn(...args: string[]) {
    const flags = ["--offline", "--provider", "fake", "--model", "one"];
    const env = {
      ...process.env,
      PATH: this.#path,
      PI_CODING_AGENT_DIR: this.agentDir,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    };
    return spawn("node", [CLI, ...flags, ...args], { cwd: this.cwd, env, stdio: "pipe" });
  }

  #receive(event: Record<string, unknown>) {
    this.events.push(String(event.type));
    if (event.type === "extension_error") this.errors.push(JSON.stringify(event));
    if (event.type === "response") this.#pending.get(String(event.id))?.(event);
    if (event.type !== "extension_ui_request") return;
    if (event.method === "notify") this.notices.push(String(event.message));
    if (event.method !== "select") return;
    const dialog = { title: String(event.title), options: event.options as string[] };
    this.dialogs.push(dialog);
    const value = this.answer(dialog);
    const reply = value === undefined ? { cancelled: true } : { value };
    this.#write({ type: "extension_ui_response", id: event.id, ...reply });
  }

  #write(command: unknown) {
    this.#child?.stdin?.write(`${JSON.stringify(command)}\n`);
  }

  async send(type: string, fields: object = {}): Promise<Record<string, unknown>> {
    const id = String(this.#next++);
    const response = new Promise<Record<string, unknown>>((done) => this.#pending.set(id, done));
    this.#write({ id, type, ...fields });
    const event = await response;
    if (!event.success) throw new Error(JSON.stringify(event));
    return (event.data ?? {}) as Record<string, unknown>;
  }

  /** Sends a prompt or a command, and waits until Pi has nothing left to do. */
  async prompt(message: string) {
    await this.send("prompt", { message });
    await this.idle();
  }

  /** Waits for the extensions too, which can still be at work when Pi has stopped streaming. */
  async idle() {
    let quiet = 0;
    for (let i = 0; quiet < 4; i++) {
      if (i > 600) throw new Error("Pi is still busy");
      await new Promise((done) => setTimeout(done, 50));
      const { isStreaming } = await this.send("get_state");
      const hasSettled =
        this.events.lastIndexOf("agent_settled") >= this.events.lastIndexOf("agent_start");
      quiet = isStreaming || !hasSettled ? 0 : quiet + 1;
    }
  }

  /** Waits for something to happen while Pi is working. */
  async until(happened: () => boolean) {
    for (let i = 0; !happened(); i++) {
      if (i > 500) throw new Error("It never happened");
      await new Promise((done) => setTimeout(done, 20));
    }
  }

  async sessionFile(): Promise<string> {
    return String((await this.send("get_state")).sessionFile);
  }

  async stop() {
    const child = this.#child;
    if (!child) return;
    this.#child = undefined;
    const exited = new Promise((done) => child.once("exit", done));
    child.stdin?.end();
    child.kill();
    await exited;
  }

  async close() {
    await this.stop();
    this.#server?.close();
    this.#server?.closeAllConnections();
    rmSync(this.root, { recursive: true, force: true });
  }

  async #serve() {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", async () => {
        const { model, messages } = JSON.parse(body) as {
          model: string;
          messages: { role: string; content: Content }[];
        };
        const shown = messages
          .filter(({ role }) => role !== "system" && role !== "developer")
          .map(({ role, content }) => `${role}: ${text(content)}`);
        const seen = {
          model,
          messages: shown,
          last: shown.at(-1) ?? "",
          images: body.split('"image_url":').length - 1,
        };
        this.requests.push(seen);
        let reply = this.script(seen);
        if (typeof reply === "object" && "wait" in reply) {
          const { wait } = reply;
          await new Promise((done) => setTimeout(done, wait).unref());
          reply = "waited";
        }
        if (typeof reply === "object" && "status" in reply) {
          response.writeHead(reply.status, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "refused" } }));
          return;
        }
        const delta =
          typeof reply === "string"
            ? { content: reply }
            : {
                tool_calls: [
                  {
                    index: 0,
                    id: `call-${this.requests.length}`,
                    type: "function",
                    function: {
                      name: (reply as { tool: string }).tool,
                      arguments: JSON.stringify((reply as { args: object }).args),
                    },
                  },
                ],
              };
        const chunk = (choice: object) =>
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model, choices: [{ index: 0, ...choice }] })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(chunk({ delta: { role: "assistant", ...delta } }));
        const finish = typeof reply === "string" ? "stop" : "tool_calls";
        response.write(chunk({ delta: {}, finish_reason: finish }));
        response.end("data: [DONE]\n\n");
      });
    });
    this.#server = server;
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const model = (id: string) => ({
      id,
      name: id,
      input: ["text", "image"],
      contextWindow: this.contextWindow,
      maxTokens: 1000,
    });
    const provider = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: "openai-completions",
      apiKey: "none",
      models: [model("one"), model("two")],
    };
    writeFileSync(
      join(this.agentDir, "models.json"),
      JSON.stringify({ providers: { fake: provider } }),
    );
  }
}
