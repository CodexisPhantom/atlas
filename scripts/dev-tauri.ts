// Runs the API server and the Tauri desktop shell together (Tauri starts the web dev server itself).
const run = (cwd: string, cmd: string[]) =>
  Bun.spawn(cmd, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

const server = run("apps/server", ["bun", "run", "dev"]);
const tauri = run("apps/web", ["bun", "run", "desktop:dev"]);

const stop = () => {
  server.kill();
  tauri.kill();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Quitting the Tauri window ends the session; a crashed server does too.
await Promise.race([tauri.exited, server.exited]);
stop();
process.exit(0);
