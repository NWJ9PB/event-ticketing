import { WebSocket, WebSocketServer } from 'ws';
import { HttpError } from '../../../packages/wire-node/src/index.mjs';
import { maintenanceBlocks } from '../../../app/Http/Middleware/Access.mjs';

const maxDisplays = 256;
const maxSessionDisplays = 8;
const heartbeatMs = 20_000;
const sharedScanCheckMs = 1000;

export function createGateMonitorStream({ auth, moduleRegistry, sharedRuntime, report }) {
  const server = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024, perMessageDeflate: false });
  const data = auth.ticketing;
  const peers = new Set(), pending = new Set();
  let closed = false, workerTimer, heartbeatTimer, delivery, cursor = 0;

  function stopTimers() {
    clearInterval(workerTimer); workerTimer = undefined;
    clearInterval(heartbeatTimer); heartbeatTimer = undefined;
    clearImmediate(delivery); delivery = undefined;
    pending.clear();
  }

  function send(peer, value) {
    if (peer.socket.readyState !== WebSocket.OPEN) return;
    if (peer.socket.bufferedAmount > 64 * 1024) { peer.socket.terminate(); return; }
    peer.socket.send(JSON.stringify(value));
  }

  function snapshot(peer, value) {
    const id = value.scan?.id ?? null;
    if (peer.last === id) return;
    send(peer, { type: 'snapshot', admitted: value.admitted, scan: value.scan });
    peer.last = id;
  }

  function publish(gates, heartbeat = false) {
    const targets = [...peers].filter(peer => peer.socket.readyState === WebSocket.OPEN && (!gates || gates.has(peer.gateId)));
    if (!targets.length) return;
    const enabled = moduleRegistry.view(auth.moduleFlags()).isEnabled('event-ticketing'), maintenance = auth.maintenance();
    const snapshots = new Map();
    for (const peer of targets) {
      try {
        if (heartbeat && !peer.alive) { peer.socket.terminate(); continue; }
        const session = auth.session(peer.token);
        if (!enabled || session?.user?.emailVerifiedAt == null || maintenanceBlocks(session.user, maintenance)) {
          peer.socket.close(1008, 'Gate access ended'); continue;
        }
        const actor = session.user.id;
        if (heartbeat) {
          data.monitorGate(actor, peer.gateId, peer.eventId);
          peer.alive = false;
          peer.socket.ping();
          send(peer, { type: 'heartbeat' });
        } else {
          if (!snapshots.has(peer.gateId)) snapshots.set(peer.gateId, data.gateMonitor(actor, peer.gateId, peer.eventId));
          else data.monitorGate(actor, peer.gateId, peer.eventId);
          snapshot(peer, snapshots.get(peer.gateId));
        }
      } catch (error) {
        if (error instanceof HttpError) peer.socket.close(1008, 'Gate access ended');
        else { report(error); peer.socket.terminate(); }
      }
    }
  }

  function safely(work) { try { work(); } catch (error) { report(error); } }

  function startTimers() {
    heartbeatTimer = setInterval(() => safely(() => publish(null, true)), heartbeatMs);
    heartbeatTimer.unref();
    if (!sharedRuntime) return;
    // One indexed scan-journal query per process with displays, not one poll per browser.
    workerTimer = setInterval(() => safely(() => {
      const changes = data.monitorChanges(cursor);
      if (!changes.length) return;
      const latest = Math.max(...changes.map(change => change.lastSequence));
      publish(new Set(changes.map(change => change.gateId)));
      cursor = latest;
    }), sharedScanCheckMs);
    workerTimer.unref();
  }

  return {
    upgrade(ctx, socket, head, { eventId, gateId }) {
      if (closed || peers.size >= maxDisplays || [...peers].filter(peer => peer.sessionId === ctx.session.id).length >= maxSessionDisplays) {
        throw new HttpError(503, 'Too many live displays.');
      }
      // Capture the cursor before the first snapshot so a concurrent worker scan cannot be skipped.
      if (!peers.size && sharedRuntime) cursor = data.monitorCursor();
      const initial = data.gateMonitor(ctx.user.id, gateId, eventId);
      server.handleUpgrade(ctx.req, socket, head, ws => {
        const peer = { socket: ws, eventId, gateId, token: ctx.authToken, sessionId: ctx.session.id, alive: true };
        ws.on('error', () => ws.terminate());
        ws.on('pong', () => { peer.alive = true; });
        ws.on('message', () => ws.close(1008, 'Read-only monitor'));
        ws.once('close', () => { peers.delete(peer); if (!peers.size) stopTimers(); });
        peers.add(peer);
        if (peers.size === 1) startTimers();
        try { snapshot(peer, initial); } catch (error) { report(error); ws.terminate(); }
      });
    },
    changed(gateId) {
      if (!peers.size) return;
      pending.add(gateId);
      delivery ??= setImmediate(() => {
        delivery = undefined;
        const gates = new Set(pending);
        pending.clear();
        safely(() => publish(gates));
      });
    },
    close() {
      if (closed) return;
      closed = true;
      stopTimers();
      for (const peer of peers) peer.socket.terminate();
      peers.clear();
      server.close();
    },
  };
}
