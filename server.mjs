#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(HERE, "index.html");
const ALLOWED_COMMANDS = new Set(["ingest", "worklist", "trace", "verify", "plan"]);
const MAX_BODY_BYTES = 16 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function send(response, status, contentType, body) {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'self'; connect-src 'self'; style-src 'unsafe-inline'",
  });
  response.end(body);
}

async function readJsonBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("Request troppo grande.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new Error(`JSON non valido: ${error.message}`);
  }
}

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost";
}

export function createServer({ port = 8787, host = "127.0.0.1" } = {}) {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      const hostHeader = request.headers.host ?? "";
      const hostName = hostHeader.replace(/:\d+$/, "").toLowerCase();
      if (!isLoopbackHost(hostName)) return send(response, 403, "text/plain; charset=utf-8", "Host non consentito.");

      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return send(response, 200, "text/html; charset=utf-8", fs.readFileSync(INDEX_PATH, "utf8"));
      }
      if (request.method === "GET" && url.pathname === "/dashboard.js") {
        return send(response, 200, "text/javascript; charset=utf-8", fs.readFileSync(path.join(HERE, "dashboard.js"), "utf8"));
      }
      if (request.method === "GET" && url.pathname === "/healthz") {
        return send(response, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true }));
      }
      if (request.method !== "POST" || url.pathname !== "/api/run") {
        return send(response, 404, "text/plain; charset=utf-8", "Not found.");
      }

      const origin = request.headers.origin;
      if (!origin || origin !== `http://${hostHeader}`) {
        return send(response, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Origin non consentita." }));
      }
      if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return send(response, 415, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Richiesto application/json." }));
      }

      const body = await readJsonBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return send(response, 400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Body non valido." }));
      }
      const keys = Object.keys(body);
      if (keys.some((key) => key !== "command" && key !== "runDir")) {
        return send(response, 400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Campi non supportati." }));
      }
      if (!ALLOWED_COMMANDS.has(body.command)) {
        return send(response, 400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Comando non consentito." }));
      }
      if (typeof body.runDir !== "string" || !body.runDir.trim() || body.runDir.length > 4096) {
        return send(response, 400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Specificare una cartella run valida." }));
      }

      const cliPath = path.join(HERE, "hela-lab.mjs");
      const child = spawn(process.execPath, [cliPath, body.command, "--run", body.runDir], {
        cwd: HERE,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      let tooLarge = false;
      const append = (chunk) => {
        if (Buffer.byteLength(output) + chunk.length > MAX_OUTPUT_BYTES) {
          tooLarge = true;
          child.kill();
          return;
        }
        output += chunk.toString("utf8");
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.on("error", (error) => {
        if (!response.headersSent) {
          send(response, 500, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: error.message }));
        }
      });
      child.on("close", (code) => {
        if (response.writableEnded || response.headersSent) return;
        const error = tooLarge ? "Output HelLab oltre il limite consentito." : null;
        send(
          response,
          code === 0 && !error ? 200 : 422,
          "application/json; charset=utf-8",
          JSON.stringify({ ok: code === 0 && !error, exitCode: code, output, error }),
        );
      });
    } catch (error) {
      if (!response.headersSent) {
        send(response, 400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: error.message }));
      }
    }
  }).listen(port, host);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.HELA_LAB_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("HELA_LAB_PORT deve essere un intero tra 1 e 65535.");
    process.exitCode = 2;
  } else {
    const server = createServer({ port });
    server.on("listening", () => console.log(`HelLab pronto su http://127.0.0.1:${port}`));
    server.on("error", (error) => {
      console.error(`HelLab non può avviare il server: ${error.message}`);
      process.exitCode = 1;
    });
  }
}
