export async function stopServer(child, exited, { timeout = 8000 } = {}) {
  const killer = setTimeout(() => child.kill("SIGKILL"), timeout);
  // The binary listens on stdin for its shutdown line (QUANTA_STDIN_CONTROL).
  child.stdin?.on("error", () => {});
  child.stdin?.write("shutdown\n", (error) => { if (error) child.kill(); });
  const code = await exited;
  clearTimeout(killer);
  return code;
}
