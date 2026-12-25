module.exports = {
  apps: [
    {
      name: 'Reimagined Automations',
      script: 'index.js',
      interpreter: 'node',
      autorestart: true,
      max_restarts: 10,
      min_uptime: 5000,
    },
  ],
};
