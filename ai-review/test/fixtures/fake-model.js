// Stands in for a model CLI in tests: reads the prompt on stdin and answers
// with the JSON in FAKE_MODEL_ANSWER, or a fixed answer per step.
let prompt = "";
process.stdin.on("data", (data) => (prompt += data));
process.stdin.on("end", () => {
  if (process.env.FAKE_MODEL_PROMPT_FILE) require("fs").appendFileSync(process.env.FAKE_MODEL_PROMPT_FILE, prompt + "\n=====\n");
  const already = prompt.includes("## Already found");
  const answer = already
    ? { summary: "Nothing new.", needs_human: false, needs_human_reason: "", findings: [] }
    : JSON.parse(process.env.FAKE_MODEL_ANSWER);
  process.stdout.write("Here is my review:\n```json\n" + JSON.stringify(answer) + "\n```\n");
});
