const catalog = '/tickets', admin = '/admin/ticketing';
const events = `${catalog}/events`, orders = `${catalog}/orders`, adminEvents = `${admin}/events`;
const event = id => `${events}/${id}`;
const order = id => `${orders}/${id}`;
const adminEvent = id => `${adminEvents}/${id}`;

export const paths = Object.freeze({
  catalog, events, orders, admin, adminEvents, event, order, adminEvent,
  gates: `${catalog}/gates`,
  pass: (orderId, ticketId) => `${order(orderId)}/passes/${ticketId}`,
  gate: (eventId, gateId) => `${event(eventId)}/gates/${gateId}`,
  adminGate: (eventId, gateId) => `${adminEvent(eventId)}/gates/${gateId}`,
  webhook: `${catalog}/stripe/webhook`,
  asset: file => `${catalog}/assets/${file}`,
});
