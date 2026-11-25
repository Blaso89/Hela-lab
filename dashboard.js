const input = document.getElementById("run");
const status = document.getElementById("status");
const output = document.getElementById("output");

document.querySelectorAll("button[data-command]").forEach((button) => {
  button.addEventListener("click", async () => {
    if (!input.value.trim()) {
      status.textContent = "Inserisci il percorso di una run.";
      return;
    }
    document.querySelectorAll("button").forEach((item) => { item.disabled = true; });
    status.textContent = `Esecuzione locale: ${button.dataset.command}…`;
    try {
      const response = await fetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: button.dataset.command, runDir: input.value.trim() }),
      });
      const result = await response.json();
      output.textContent = result.output || result.error || "Nessun output.";
      status.textContent = result.ok ? "Completato." : `Errore (exit ${result.exitCode ?? response.status}).`;
    } catch (error) {
      status.textContent = "Errore di comunicazione con HelLab.";
      output.textContent = String(error);
    } finally {
      document.querySelectorAll("button").forEach((item) => { item.disabled = false; });
    }
  });
});
