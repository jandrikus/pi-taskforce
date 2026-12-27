// The suite runs as a root session, whatever process started it. Inside a
// pi-taskforce subagent the environment says otherwise, and every test reading
// its own identity would see the subagent's. A HarnessKit launcher sets the
// agent roster and the profile identity, which would replace the ones each test sets up.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("PI_TASKFORCE_") || key === "HARNESSKIT_AGENT_DIR" || key === "HK_IDENTITY_FILE") delete process.env[key];
}
