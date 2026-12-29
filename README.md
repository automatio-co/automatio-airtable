# Automatio script for Airtable

`research-your-records.js` for the Airtable **Scripting** extension. For each record without an answer it does one of three jobs and writes the result in the record:

- gives the record to an AI agent as a task ("Find what this company sells...")
- reads the web page in the record (1 credit)
- takes a picture of the web page in the record and puts it in an attachment field (2 credits)

It shows how many records it will take and what that costs before it sends anything. At most 10 tasks or 50 pages in one run.

**It never pays twice for a record.** The task's own key is saved in the record before the start. If the script is closed or the connection breaks, the next run finds the same task and only reads its answer.

**The API key** is asked for at every run, taken off the screen once you gave it, and never saved. Airtable has no private place for a key in this extension: script settings are shared with everyone in the base. Make a key at https://automatio.ai/integrations?tab=api-keys.

## Use it

1. Add the Scripting extension to a base and paste the script.
2. In the settings choose the job, the table, the field to work from, a long text field (or an attachment field for pictures) for the answer, and a single line text field for the task ID.
3. Press Run.

```sh
npm test   # runs the script against a fake Airtable and a fake API
```

MIT licence. Help: support@automatio.ai
