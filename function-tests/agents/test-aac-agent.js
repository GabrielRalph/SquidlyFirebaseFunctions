const PROJECT_ID = "demo-squidly-2fe27";
const REGION = "australia-southeast1";
const AUTH_URL = "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1";
const FN_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}`;

async function getEmulatorToken() {
  const res = await fetch(`${AUTH_URL}/accounts:signUp?key=fake-api-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Auth emulator error: ${JSON.stringify(json)}`);
  return { uid: json.localId, idToken: json.idToken };
}

async function callFn(name, data, idToken) {
  const res = await fetch(`${FN_URL}/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ data }),
  });
  const json = await res.json();
  if (!res.ok || json.error) {
    throw new Error(`${name} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json.result;
}

async function main() {
  const { uid, idToken } = await getEmulatorToken();
  console.log("Emulator user uid:", uid);

  // Turn 1: incomplete requirements -> agent should ask for grid size
  const turn1 = await callFn("AACAgent-onInvokeAgent", { message: "Make a food board" }, idToken);
  console.log("\nTurn 1:", turn1);

  // Turn 2: supply grid size -> agent should generate outputBoard
  const turn2 = await callFn("AACAgent-onInvokeAgent", { message: "2 rows by 3 columns" }, idToken);
  console.log("\nTurn 2 reply:", turn2.reply);
  console.log("Turn 2 board buttons:", turn2.outputBoard?.buttons?.length);

  // Verify persisted thread state
  const thread = await callFn("AACAgent-onGetThread", {}, idToken);
  console.log("\nThread messages:", thread.messages.length, "isRunning:", thread.isRunning);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
