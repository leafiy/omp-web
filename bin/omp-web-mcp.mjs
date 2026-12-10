// Loaded only in persistent web OMP processes. Access the already running manager;
// never call load(), start a connection, or send native errors/config to the host.
export default function (omp) {
  let timer, generation = 0;
  const stop = () => { generation++; clearInterval(timer); };
  omp.on("session_shutdown", stop);
  omp.on("session_start", async (_event, ctx) => {
    stop();
    const epoch = generation;
    let MCPManager;
    try { ({ MCPManager } = await import("@oh-my-pi/pi-coding-agent/mcp")); }
    catch { return; } // Older OMP: the chat remains usable without the status bridge.
    if (!MCPManager || epoch !== generation) return;
    let last, reading = false;
    const refresh = async () => {
      if (reading) return;
      reading = true;
      try {
        const manager = await MCPManager.instance();
        const rows = manager ? (await manager.listServers()).map(({ name, status, tools }) => ({ name, status, tools: tools?.slice(0, 200) })) : (await MCPManager.available()) ? null : [];
        const payload = JSON.stringify(rows);
        if (epoch === generation && payload !== last) { ctx.ui.notify("omp-web:mcp-status:" + payload, "info"); last = payload; }
      } catch {
        if (epoch === generation && last !== "null") { ctx.ui.notify("omp-web:mcp-status:null", "info"); last = "null"; }
      } finally { reading = false; }
    };
    timer = setInterval(refresh, 3000); timer.unref?.();
    await refresh();
  });
}
