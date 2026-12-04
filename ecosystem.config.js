module.exports = {
  apps: [
    {
      name: "aysara-service-a-aggregators",
      script: "./src/serviceA_aggregators.js",
      restart_delay: 5000,
      max_memory_restart: "900M"
    },
    {
      name: "aysara-service-b-whatsapp",
      script: "./src/serviceB_whatsapp.js",
      restart_delay: 5000,
      max_memory_restart: "500M"
    }
  ]
};
