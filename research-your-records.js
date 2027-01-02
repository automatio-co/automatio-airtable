/**
 * Automatio: research your records
 *
 * Gives each record of a table to an AI agent, or reads or pictures the web page
 * in each record, and writes the answer back into the record.
 *
 * What it sends out: the text of the field you choose and your instruction, to
 * https://automatio.ai only. Your API key is asked for at every run. It is never
 * saved in the script, in its settings or in the base.
 *
 * MIT licence. Help: support@automatio.ai. API: https://automatio.ai/api-docs
 */

const API = "https://automatio.ai";
const KEYS_PAGE = "https://automatio.ai/integrations?tab=api-keys";
const MOST_TASKS = 10;
const MOST_PAGES = 50;
const WAIT_MINUTES = 15;
const POLL_SECONDS = 5;
const TEXT_LIMIT = 90000; // A long text cell holds 100,000 characters.
const STARTING = "starting:";

const settings = input.config({
  title: "Automatio: research your records",
  description:
    "Give each record to an AI agent, or read or picture the web page in it, and get the answer in the record. Records that already have an answer are left alone. You need an API key from automatio.ai; the work uses that account's credits.",
  items: [
    input.config.select("job", {
      label: "What to do with each record",
      options: [
        { label: "Give it to the AI agent as a task", value: "task" },
        { label: "Read the web page in it (1 credit each)", value: "page" },
        { label: "Take a picture of the web page in it (2 credits each)", value: "picture" },
      ],
    }),
    input.config.table("table", { label: "Table" }),
    input.config.field("source", {
      label: "Field to work from",
      description: "A company name, a topic, a question or a web address.",
      parentTable: "table",
    }),
    input.config.field("answer", {
      label: "Field for the answer",
      description:
        "A long text field for tasks and pages, an attachment field for pictures.",
      parentTable: "table",
    }),
    input.config.field("taskId", {
      label: "Field for the task ID (tasks only)",
      description:
        "A single line text field. It lets the script pick up a running task instead of paying for a new one. Clear it, and the answer, to run a record again.",
      parentTable: "table",
    }),
    input.config.text("instruction", {
      label: "Instruction for the agent (tasks only)",
      description:
        "For example: Find what this company sells and who its customers are. Three sentences, with the addresses of your sources.",
    }),
  ],
});

const STATUS_TEXT = {
  400: "Automatio could not use this input.",
  401: `Automatio does not accept this API key. Make one at ${KEYS_PAGE}`,
  402: "The Automatio account, or this key's budget, is out of credits.",
  403: `This API key may not do this. Tick "Agent runs" for tasks and "Data tools" for pages and pictures at ${KEYS_PAGE}`,
  404: "Automatio does not know this task ID for this account. Clear the field to start again.",
  409: "The instruction or the record changed since this task was started. Clear the task ID field to start again.",
  429: "Too many requests at once. Wait a minute and run the script again.",
};

const pause = (seconds) =>
  new Promise((next) => setTimeout(next, seconds * 1000));

class Problem extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
  /** The account's own problem: going on with other records cannot help. */
  get stopsAll() {
    return [401, 402, 403, 429].includes(this.status);
  }
  /** No clear answer: a task may have started. */
  get unknown() {
    return !this.status || this.status >= 500;
  }
}

async function call(key, method, path, payload) {
  let response;
  let raw;
  try {
    response = await remoteFetchAsync(`${API}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    raw = await response.text();
  } catch {
    throw new Problem("The connection to Automatio was lost.", 0);
  }
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    // Not our answer. The status below says what happened.
  }
  if (!response.ok || !body) {
    const own = [body?.error, body?.remedy?.action]
      .filter((part) => typeof part === "string" && part)
      .join(" ");
    throw new Problem(
      own ||
        STATUS_TEXT[response.status] ||
        "Automatio could not finish this request. Run the script again in a minute.",
      response.ok ? 502 : response.status
    );
  }
  return body;
}

async function tool(key, name, payload) {
  const answer = await call(key, "POST", `/api/v1/tools/${name}`, payload);
  if (answer.success === false || !answer.data) {
    throw new Problem(answer.error || "Automatio could not get this page.", 502);
  }
  return answer.data;
}

function webAddress(text) {
  const url = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  if (!/^https?:\/\/[^\s/]+\.[^\s/]+/i.test(url)) {
    throw new Problem(`"${text}" is not a web address.`, 400);
  }
  return url;
}

const cut = (text) =>
  text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n\n[Text cut here]` : text;

function randomKey() {
  const hex = () => Math.floor(Math.random() * 16 ** 8).toString(16).padStart(8, "0");
  return `airtable-${Date.now().toString(16)}-${hex()}${hex()}${hex()}`;
}

function checkFields() {
  const { job, answer, taskId, source } = settings;
  const texts = ["multilineText", "richText"];
  if (job === "picture" && answer.type !== "multipleAttachments") {
    return `"${answer.name}" must be an attachment field to hold pictures.`;
  }
  if (job !== "picture" && !texts.includes(answer.type)) {
    return `"${answer.name}" must be a long text field to hold the answer.`;
  }
  if (job === "task" && !["singleLineText", "multilineText"].includes(taskId.type)) {
    return `"${taskId.name}" must be a single line text field.`;
  }
  if (job === "task" && new Set([source.id, answer.id, taskId.id]).size < 3) {
    return "Choose three different fields.";
  }
  if (source.id === answer.id) {
    return "Choose a different field for the answer.";
  }
  if (job === "task" && !(settings.instruction || "").trim()) {
    return "Write an instruction for the agent in the settings.";
  }
  return null;
}

/**
 * Starts the task of a record, or finds the one that already runs. The task's own
 * key is saved in the record BEFORE the start, so a script that is closed or loses
 * the connection never pays for the same record twice.
 */
/** An agent can begin with a remark about its work. The line separates that from the text. */
const LINE = /^[ \t*`]*={3,}[ \t]*TEXT[ \t]*={3,}[ \t*`]*$/im;
function textOnly(answer) {
  const line = LINE.exec(answer);
  if (!line) return answer.trim();
  return answer.slice(line.index + line[0].length).trim() || answer.slice(0, line.index).trim();
}

async function openTask(key, record) {
  const { table, source, taskId, instruction } = settings;
  const saved = record.getCellValueAsString(taskId.id).trim();
  if (saved && !saved.startsWith(STARTING)) {
    return saved;
  }
  const onceKey = saved ? saved.slice(STARTING.length) : randomKey();
  if (!saved) {
    await table.updateRecordAsync(record.id, { [taskId.id]: STARTING + onceKey });
  }
  const payload = {
    goal: `${instruction.trim()}\n\n${source.name}: ${record.getCellValueAsString(source.id).trim()}\n\nWrite a line that holds only === TEXT === directly before the finished text. What stands above that line is not stored.`,
    idempotencyKey: onceKey,
  };
  let started;
  try {
    started = await call(key, "POST", "/api/v1/agent", payload);
  } catch (problem) {
    if (!problem.unknown) {
      // A clear no: nothing runs, so the record is free again. 409 means something does.
      if (problem.status !== 409) {
        await table.updateRecordAsync(record.id, { [taskId.id]: "" });
      }
      throw problem;
    }
    await pause(2);
    started = await call(key, "POST", "/api/v1/agent", payload);
  }
  if (!started.jobId) {
    throw new Problem("Automatio returned no task ID. Run the script again.", 502);
  }
  await table.updateRecordAsync(record.id, { [taskId.id]: started.jobId });
  return started.jobId;
}

async function runTasks(key, records) {
  const { table, answer } = settings;
  const open = new Map();
  const notes = [];
  for (const record of records) {
    try {
      open.set(record, await openTask(key, record));
      output.markdown(`Started: **${record.name}**`);
    } catch (problem) {
      notes.push([record.name, problem.message]);
      if (problem.stopsAll) {
        break;
      }
    }
  }
  const end = Date.now() + WAIT_MINUTES * 60 * 1000;
  while (open.size > 0) {
    for (const [record, id] of [...open]) {
      let task;
      try {
        task = await call(key, "GET", `/api/v1/agent/${encodeURIComponent(id)}`);
      } catch (problem) {
        if (problem.unknown || problem.status === 429) {
          continue; // Read it again in the next round.
        }
        open.delete(record);
        notes.push([record.name, problem.message]);
        continue;
      }
      if (task.status === "completed") {
        const text =
          typeof task.result === "string" ? textOnly(task.result) : JSON.stringify(task.result ?? "");
        await table.updateRecordAsync(record.id, {
          [answer.id]: cut(text || "The agent finished without a text."),
        });
        open.delete(record);
        output.markdown(`Done: **${record.name}** (${task.creditsSpent ?? 0} credits)`);
      } else if (task.status === "failed" || task.status === "cancelled") {
        open.delete(record);
        notes.push([
          record.name,
          `The task ${task.status === "failed" ? "failed" : "was stopped"}. Clear the task ID field to start again.`,
        ]);
      } else if (task.status === "awaiting_input") {
        open.delete(record);
        const asked = task.awaitingInput?.question ?? "";
        notes.push([
          record.name,
          `The agent has a question. Answer it in the chat on automatio.ai, then run the script again. ${asked}`.trim(),
        ]);
      }
    }
    if (open.size === 0) {
      break;
    }
    if (Date.now() + POLL_SECONDS * 1000 > end) {
      for (const record of open.keys()) {
        notes.push([record.name, "Still running. Run the script again later to get the answer."]);
      }
      break;
    }
    await pause(POLL_SECONDS);
  }
  return notes;
}

async function runPages(key, records) {
  const { job, table, source, answer } = settings;
  const notes = [];
  for (const record of records) {
    try {
      const url = webAddress(record.getCellValueAsString(source.id).trim());
      if (job === "page") {
        const page = await tool(key, "web_read_url", { url });
        const text = [page.title, page.content].filter(Boolean).join("\n\n");
        await table.updateRecordAsync(record.id, {
          [answer.id]: cut(text || "This page has no text."),
        });
      } else {
        const shot = await tool(key, "web_screenshot", { url });
        if (!shot.screenshotUrl) {
          throw new Problem("Automatio returned no picture for this page.", 502);
        }
        // Airtable copies the picture into the base.
        await table.updateRecordAsync(record.id, {
          [answer.id]: [{ url: shot.screenshotUrl }],
        });
      }
      output.markdown(`Done: **${record.name}**`);
    } catch (problem) {
      notes.push([record.name, problem.message]);
      if (problem.stopsAll) {
        break;
      }
    }
  }
  return notes;
}

async function main() {
  const { job, table, source, answer, taskId } = settings;
  output.markdown("# Automatio: research your records");
  const wrong = checkFields();
  if (wrong) {
    output.markdown(`${wrong} Open the script's settings to change it.`);
    return;
  }
  const query = await table.selectRecordsAsync({
    fields: job === "task" ? [source, answer, taskId] : [source, answer],
  });
  const waiting = query.records.filter(
    (record) =>
      record.getCellValueAsString(source.id).trim() &&
      !record.getCellValueAsString(answer.id).trim()
  );
  if (waiting.length === 0) {
    output.markdown(`Nothing to do: every record with "${source.name}" has an answer.`);
    return;
  }
  const most = job === "task" ? MOST_TASKS : MOST_PAGES;
  const chosen = waiting.slice(0, most);
  const cost = {
    task: "Each task uses the credits its work needs.",
    page: `This costs up to ${chosen.length} credits.`,
    picture: `This costs up to ${chosen.length * 2} credits.`,
  }[job];
  output.markdown(
    `**${waiting.length}** records have no answer yet. This run takes **${chosen.length}**. ${cost}`
  );
  const go = await input.buttonsAsync("Go on?", [
    { label: `Run ${chosen.length}`, value: "run", variant: "primary" },
    { label: "Only the first one", value: "one" },
    { label: "Cancel", value: "cancel" },
  ]);
  if (go === "cancel") {
    output.markdown("Nothing was sent.");
    return;
  }
  const key = (
    await input.textAsync(
      `Paste your Automatio API key (it starts with aut_ and is not saved). Make one at ${KEYS_PAGE}`
    )
  ).trim();
  // Airtable leaves the typed key readable on the screen until the output is cleared.
  await output.clear();
  output.markdown("# Automatio: research your records");
  if (!key) {
    output.markdown("The script needs an API key. Nothing was sent.");
    return;
  }
  const records = go === "one" ? chosen.slice(0, 1) : chosen;
  const notes =
    job === "task" ? await runTasks(key, records) : await runPages(key, records);
  if (notes.length > 0) {
    output.markdown("## Not finished");
    output.table(notes.map(([record, reason]) => ({ Record: record, Reason: reason })));
  }
  const left = waiting.length - records.length;
  output.markdown(
    left > 0 ? `Finished. ${left} more records wait: run the script again.` : "Finished."
  );
}

await main();
