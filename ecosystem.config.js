module.exports = {
  apps: [
    {
      name: "aysara-service-b-whatsapp",
      script: "./src/serviceB_whatsapp.js",
      max_memory_restart: "350M",
      restart_delay: 5000
    },
    {
      name: "aysara-service-a-aggregators",
      script: "./src/serviceA_aggregators.js",
      max_memory_restart: "1200M",
      restart_delay: 8000
    },
    {
      name: "aysara-service-c-health",
      script: "./src/serviceC_health.js",
      max_memory_restart: "180M",
      restart_delay: 5000
    }
  ]
};
