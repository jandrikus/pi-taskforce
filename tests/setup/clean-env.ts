// The suite runs as a root session, whatever process started it. Inside a
// pi-taskforce subagent the environment says otherwise, and every test reading
// its own identity would see the subagent's. A HarnessKit launcher sets the
// agent roster, which would replace the one each test sets up.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("PI_TASKFORCE_") || key === "HARNESSKIT_AGENT_DIR") delete process.env[key];
}
