// Local stand-in for the public TLS edge, for demos on one machine.
// Terminates TLS for the two public hosts and pipes each connection, chosen by SNI,
// to the UI edge or the control plane. The key and certificate live in var/localdomain.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

const dir = path.resolve(process.env.PA_LOCALDOMAIN_DIR ?? "var/localdomain");
const port = Number(process.env.FRONT_PORT ?? 8443);
const routes = {
  [process.env.PA_PRIMARY_HOST ?? "agent.example.com"]: Number(process.env.FRONT_EDGE_PORT ?? 4997),
  [process.env.PA_WORKSPACE_HOST ?? "workspace.example.com"]: Number(process.env.FRONT_CONTROL_PORT ?? 4992),
};

const server = tls.createServer(
  { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) },
  (sock) => {
    const to = routes[sock.servername];
    if (!to) return sock.destroy();
    const up = net.connect(to, "127.0.0.1");
    const end = () => {
      sock.destroy();
      up.destroy();
    };
    sock.on("error", end);
    up.on("error", end);
    sock.pipe(up).pipe(sock);
  },
);
server.listen(port, "127.0.0.1", () => console.log(`front on 127.0.0.1:${port}`));
