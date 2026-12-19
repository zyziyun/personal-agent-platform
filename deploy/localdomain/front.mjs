// Local stand-in for the public TLS edge, for demos on one machine.
// Terminates TLS for the two public hosts and pipes each connection, chosen by SNI,
// to the UI edge or the control plane. The key and certificate live in var/localdomain.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

/** A TLS server that sends each connection to `routes[SNI name]` on 127.0.0.1 and drops unknown names. */
export function createFront(routes, { key, cert }) {
  return tls.createServer({ key, cert }, (sock) => {
    const to = Object.hasOwn(routes, sock.servername ?? "") ? routes[sock.servername] : null;
    if (!to) return sock.destroy();
    const up = net.connect(to, "127.0.0.1");
    const end = () => {
      sock.destroy();
      up.destroy();
    };
    sock.on("error", end);
    up.on("error", end);
    sock.pipe(up).pipe(sock);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(process.env.PA_LOCALDOMAIN_DIR ?? "var/localdomain");
  const port = Number(process.env.FRONT_PORT ?? 8443);
  const routes = {
    [process.env.PA_PRIMARY_HOST ?? "agent.example.com"]: Number(process.env.FRONT_EDGE_PORT ?? 4997),
    [process.env.PA_WORKSPACE_HOST ?? "workspace.example.com"]: Number(process.env.FRONT_CONTROL_PORT ?? 4992),
  };
  const front = createFront(routes, {
    key: fs.readFileSync(path.join(dir, "key.pem")),
    cert: fs.readFileSync(path.join(dir, "cert.pem")),
  });
  front.listen(port, "127.0.0.1", () => console.log(`front on 127.0.0.1:${port}`));
}
