require('dotenv').config();
const app = require('./app');

const PORT = process.env.PORT || 4002;

const notifier = require('./services/lifecycleNotifier');

app.listen(PORT, () => {
  console.log(`ant-registrar listening on port ${PORT}`);
  // Registrar -> resolver lifecycle push (ANR-003). Delivery state is
  // persisted, so pending events are retried after a restart.
  if (process.env.LIFECYCLE_PUSH_ENABLED !== 'false') {
    notifier.start({ intervalMs: Number(process.env.LIFECYCLE_DELIVERY_INTERVAL_MS) || undefined });
  }
});
