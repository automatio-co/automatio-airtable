import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { FakeApi, GOOD_KEY } from "./fake-api.mjs";

const code = readFileSync(new URL("../research-your-records.js", import.meta.url), "utf8");
const AsyncFunction = (async () => {}).constructor;
let api;

const field = (id, type) => ({ id, name: id, type });

/** A small copy of Airtable: a table in memory, the settings and the buttons. */
function makeBase(rows, options = {}) {
  const job = options.job ?? "task";
  const table = {
    writes: [],
    records: rows.map((row, index) => ({
      id: `rec${index}`,
      name: `Record ${index}`,
      cells: { source: "", answer: "", taskId: "", ...row },
      getCellValueAsString(id) {
        const value = this.cells[id];
        return typeof value === "string" ? value : value ? JSON.stringify(value) : "";
      },
    })),
    selectRecordsAsync: async () => ({ records: table.records }),
    updateRecordAsync: async (id, cells) => {
      table.writes.push({ id, cells });
      Object.assign(table.records.find((one) => one.id === id).cells, cells);
      if (options.closeAfterWrite === table.writes.length) {
        throw new Error("the person closed the script");
      }
    },
  };
  const settings = {
    job,
    table,
    source: field("source", "singleLineText"),
    answer: field("answer", options.answerType ?? (job === "picture" ? "multipleAttachments" : "multilineText")),
    taskId: field("taskId", "singleLineText"),
    instruction: options.instruction ?? "Find what this company sells.",
  };
  return { table, settings };
}

async function run({ table, settings }, { key = GOOD_KEY, button = "run" } = {}) {
  const said = [];
  const config = (value) => {
    assert.equal(value.title, "Automatio: research your records");
    // Settings are shared with everyone in the base: no item may ask for the key.
    assert.doesNotMatch(JSON.stringify(value.items), /paste/i);
    return settings;
  };
  for (const name of ["select", "table", "field", "text"]) {
    config[name] = (id, options) => ({ id, ...options });
  }
  const input = {
    config,
    buttonsAsync: async () => button,
    // Airtable keeps an answered question on the screen, the typed text included.
    textAsync: async () => {
      said.push(`typed: ${key}`);
      return key;
    },
  };
  const output = {
    markdown: (text) => said.push(text),
    table: (list) => said.push(JSON.stringify(list)),
    clear: async () => said.splice(0),
  };
  const remoteFetchAsync = (url, options) =>
    fetch(url.replace("https://automatio.ai", api.base), options);
  // Time runs 500 times faster, so the 15 minutes of waiting take 2 seconds.
  const from = Date.now();
  const FastDate = { now: () => from + (Date.now() - from) * 500 };
  const fastTimeout = (next, ms) => setTimeout(next, ms / 500);
  const script = new AsyncFunction(
    "input", "output", "remoteFetchAsync", "setTimeout", "Date", code
  );
  await script(input, output, remoteFetchAsync, fastTimeout, FastDate);
  assert.equal(JSON.stringify(table.writes).includes(key || "no key"), false, "the key is never written");
  assert.equal(said.join("\n").includes(key || "no key"), false, "the key does not stay on the screen");
  return said.join("\n");
}

before(async () => {
  api = new FakeApi();
  await api.start();
});
after(() => api.stop());
beforeEach(() => {
  api.tasks = [];
  api.calls = [];
  api.mode = "ok";
  api.dropAfterStart = 0;
  api.readsUntilDone = 1;
  api.badPages.clear();
  api.longText = "";
});

describe("tasks", () => {
  it("fills the records that have no answer and leaves the others alone", async () => {
    api.readsUntilDone = 3;
    const base = makeBase([{ source: "Acme" }, { source: "Beta", answer: "old" }, { source: "" }, { source: "Gamma" }]);
    await run(base);
    assert.deepEqual(base.table.records.map((one) => one.cells.answer), ["All done.", "old", "", "All done."]);
    assert.equal(api.tasks.length, 2);
    assert.match(api.tasks[0].goal, /^Find what this company sells\.\n\nsource: Acme\n\n.*=== TEXT ===/);
  });

  it("a slow task ends in time, and the next run picks it up without paying again", async () => {
    api.readsUntilDone = 1e9;
    const base = makeBase([{ source: "Acme" }]);
    assert.match(await run(base), /Still running/);
    api.readsUntilDone = 1;
    await run(base);
    assert.equal(base.table.records[0].cells.answer, "All done.");
    assert.equal(api.tasks.length, 1);
  });

  it("a lost connection after the start never makes a second task", async () => {
    api.dropAfterStart = 1;
    const base = makeBase([{ source: "Acme" }]);
    await run(base);
    assert.equal(api.tasks.length, 1);
    assert.equal(base.table.records[0].cells.answer, "All done.");
  });

  it("two lost connections: the next run finds the same task", async () => {
    api.dropAfterStart = 2;
    const base = makeBase([{ source: "Acme" }]);
    assert.match(await run(base), /connection to Automatio was lost/);
    assert.match(base.table.records[0].cells.taskId, /^starting:/);
    await run(base);
    assert.equal(api.tasks.length, 1);
    assert.equal(base.table.records[0].cells.answer, "All done.");
  });

  it("a script closed in the middle of a start does not pay twice", async () => {
    const base = makeBase([{ source: "Acme" }], { closeAfterWrite: 2 });
    base.table.records[0].cells.taskId = "";
    await run(base).catch(() => {});
    base.table.records[0].cells.taskId = base.table.writes[0].cells.taskId;
    base.table.records[0].cells.answer = "";
    await run(base);
    assert.equal(api.tasks.length, 1);
  });

  it("402 stops at the first record and frees it for later", async () => {
    api.mode = "402";
    const base = makeBase([{ source: "Acme" }, { source: "Beta" }]);
    assert.match(await run(base), /Raise the key's budget/);
    assert.equal(api.calls.length, 1);
    assert.equal(base.table.records[0].cells.taskId, "");
  });

  it("shows the agent's question", async () => {
    api.mode = "question";
    assert.match(await run(makeBase([{ source: "Acme" }])), /Which country\?/);
  });

  it("takes ten records in one run", async () => {
    const base = makeBase(Array.from({ length: 12 }, (_, n) => ({ source: `C${n}` })));
    assert.match(await run(base), /2 more records wait/);
    assert.equal(api.tasks.length, 10);
  });
});

describe("pages and pictures", () => {
  it("reads pages, cuts long ones and goes on after a bad one", async () => {
    api.longText = "a".repeat(120_000);
    api.badPages.add("https://bad.example");
    const base = makeBase([{ source: "bad.example" }, { source: "https://good.example" }, { source: "no address" }], { job: "page" });
    const said = await run(base);
    assert.match(said, /could not finish this request/);
    assert.match(said, /not a web address/);
    assert.doesNotMatch(said, /DOCTYPE/);
    const text = base.table.records[1].cells.answer;
    assert.ok(text.length < 100_000 && text.endsWith("[Text cut here]"));
  });

  it("puts a picture in an attachment field", async () => {
    const base = makeBase([{ source: "good.example" }], { job: "picture" });
    await run(base);
    assert.deepEqual(base.table.records[0].cells.answer, [{ url: "https://files.example/shot.png" }]);
  });
});

describe("nothing is sent", () => {
  for (const [name, base, options, words] of [
    ["when the answer field has the wrong type", { answerType: "number" }, {}, /must be a long text field/],
    ["when the person cancels", {}, { button: "cancel" }, /Nothing was sent/],
    ["without a key", {}, { key: "" }, /needs an API key/],
    ["without an instruction", { instruction: " " }, {}, /Write an instruction/],
  ]) {
    it(name, async () => {
      assert.match(await run(makeBase([{ source: "Acme" }], base), options), words);
      assert.equal(api.calls.length, 0);
    });
  }
  for (const [mode, words] of [["429", /Too many requests/], ["403", /Agent runs/]]) {
    it(`${mode} is said in words`, async () => {
      api.mode = mode;
      assert.match(await run(makeBase([{ source: "Acme" }])), words);
    });
  }
  it("a wrong key is said in words", async () => {
    assert.match(await run(makeBase([{ source: "Acme" }]), { key: "aut_wrong" }), /Invalid API key/);
  });
});
