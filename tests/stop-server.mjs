export async function stopServer(child, exited, { timeout = 8000 } = {}) {
  const killer = setTimeout(() => child.kill("SIGKILL"), timeout);
  if (process.platform === "win32" && child.connected) child.send("shutdown", (error) => { if (error) child.kill(); });
  else child.kill();
  const code = await exited;
  clearTimeout(killer);
  return code;
}
