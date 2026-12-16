// PM2 process list for the Oracle VPS. Start: pm2 start ecosystem.config.cjs && pm2 save
// All daemons are outbound-only (HMAC-signed HTTPS to the Worker) and run in IST.
const common = { cwd: __dirname, instances: 1, autorestart: true, max_restarts: 50, restart_delay: 5000, time: true, env: { NODE_ENV: 'production', TZ: 'Asia/Kolkata' } };

module.exports = {
  apps: [
    { ...common, name: 'atb-broker-gateway', script: 'gateway/index.mjs', max_memory_restart: '1200M' }, // loads the instrument master for orders
    { ...common, name: 'atb-backfill', script: 'ingest/backfill.mjs', max_memory_restart: '1200M' }, // instrument master is large
    { ...common, name: 'atb-live', script: 'ingest/live.mjs', max_memory_restart: '1200M' },
    { ...common, name: 'atb-news', script: 'ingest/news.mjs', max_memory_restart: '200M' },
    { ...common, name: 'atb-quotes', script: 'quotes/scraper.js', max_memory_restart: '800M' }, // Playwright → global quotes every 15 min
    { ...common, name: 'atb-calendar', script: 'quotes/calendar.js', max_memory_restart: '800M' }, // Playwright → economic calendar every 30 min
    { ...common, name: 'atb-sysprobe', script: 'agents/sysprobe.mjs', max_memory_restart: '200M' },
  ],
};
