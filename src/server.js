// Starts the HTTP server and shuts it down gracefully.
const app = require('./app');
const config = require('./config');
const { pool } = require('./db');

const server = app.listen(config.port, () => {
  console.log(`Payments API on :${config.port}`);
});

// On deploy/scale-in (SIGTERM from ECS/Kubernetes), stop taking new requests and let
// in-flight ones finish, so we don't abandon payments halfway.
function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));