module.exports = {
  apps: [
    {
      name: "aysara-service-b-whatsapp",
      script: "/home/ubuntu/aysara-cloud-bridge/src/serviceB_whatsapp.js",
      cwd: "/home/ubuntu/aysara-cloud-bridge",
      max_memory_restart: "350M",
      restart_delay: 5000
    },
    {
      name: "aysara-service-a-aggregators",
      script: "/home/ubuntu/aysara-cloud-bridge/src/serviceA_aggregators.js",
      cwd: "/home/ubuntu/aysara-cloud-bridge",
      max_memory_restart: "1200M",
      restart_delay: 8000
    },
    {
      name: "aysara-service-c-health",
      script: "/home/ubuntu/aysara-cloud-bridge/src/serviceC_health.js",
      cwd: "/home/ubuntu/aysara-cloud-bridge",
      max_memory_restart: "180M",
      restart_delay: 5000
    },
    {
      name: "aysara-mcp",
      script: "/home/ubuntu/aysara-mcp/server.js",
      cwd: "/home/ubuntu/aysara-mcp",
      max_memory_restart: "200M",
      restart_delay: 3000
    },
    {
      name: "aysara-mcp-tunnel",
      script: "/usr/bin/bash",
      args: ["-c", "cloudflared tunnel --url http://127.0.0.1:8787"],
      cwd: "/home/ubuntu/aysara-mcp",
      restart_delay: 5000
    },
    {
      name: "aysara-tunnel-watcher",
      script: "/home/ubuntu/aysara-cloud-bridge/src/tunnel_watcher.js",
      cwd: "/home/ubuntu/aysara-cloud-bridge",
      max_memory_restart: "150M",
      restart_delay: 5000
    }
  ]
};
