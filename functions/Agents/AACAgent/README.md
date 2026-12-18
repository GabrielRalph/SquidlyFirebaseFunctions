# User Guide

Start the emulator to test the AAC agent locally

```bash
firebase emulators:start --project demo-squidly-2fe27 --only auth,firestore,functions
```

To run the test case, execute the following commands:

```bash
node --test functions/Agents/AACAgent/main.test.js
```

```bash
node function-tests/agents/test-aac-agent.js
```
