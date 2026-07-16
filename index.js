const mineflayer = require('mineflayer');
const { createClient } = require('@supabase/supabase-js');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const SB_URL = process.env.SUPABASE_URL || 'https://azezkzvjpgcvrubbwuep.supabase.co';
const SB_KEY = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF6ZXprenZqcGdjdnJ1YmJ3dWVwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM4NTM0OTQsImV4cCI6MjA5OTQyOTQ5NH0.ZZMvTSubWXui--aiHx1LVtRDHYEKTQGc5sY8RgVLKVQ';

const supabase = createClient(SB_URL, SB_KEY);

// Map of active bots: dashId -> { bot, config }
const activeBots = new Map();
const logs = new Map();

function addLog(dashId, msg) {
  const prev = logs.get(dashId) || '';
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  const updated = (prev + '\n' + line).split('\n').slice(-50).join('\n');
  logs.set(dashId, updated);
  supabase.from('bots').update({ log: updated }).eq('dash_id', dashId).then(() => {});
  console.log(`[${dashId.slice(0,6)}] ${msg}`);
}

async function setStatus(dashId, status) {
  await supabase.from('bots').update({ status }).eq('dash_id', dashId);
}

function startBot(config) {
  const { dash_id, bot_name, server_ip, server_port, mc_version, spawn_x, spawn_z, behavior } = config;

  if (activeBots.has(dash_id)) {
    stopBot(dash_id);
  }

  addLog(dash_id, `Connecting to ${server_ip}:${server_port} as ${bot_name}...`);

  let bot;
  try {
    bot = mineflayer.createBot({
      host: server_ip,
      port: parseInt(server_port) || 25565,
      username: bot_name,
      version: mc_version,
      auth: 'offline'
    });
  } catch (e) {
    addLog(dash_id, `Failed to create bot: ${e.message}`);
    setStatus(dash_id, 'offline');
    return;
  }

  bot.loadPlugin(pathfinder);
  activeBots.set(dash_id, { bot, config });

  bot.once('spawn', async () => {
    addLog(dash_id, `✓ Spawned in world`);
    await setStatus(dash_id, 'online');

    // Teleport to spawn coords
    try {
      bot.chat(`/tp ${bot_name} ${spawn_x} ~ ${spawn_z}`);
    } catch {}

    // Start behavior loop
    startBehavior(dash_id, bot, behavior);
  });

  bot.on('kicked', (reason) => {
    addLog(dash_id, `Kicked: ${reason}`);
    setStatus(dash_id, 'offline');
    activeBots.delete(dash_id);
    // Auto reconnect after 5s
    setTimeout(() => {
      addLog(dash_id, 'Reconnecting...');
      startBot(config);
    }, 5000);
  });

  bot.on('error', (err) => {
    addLog(dash_id, `Error: ${err.message}`);
  });

  bot.on('end', () => {
    addLog(dash_id, 'Disconnected');
    setStatus(dash_id, 'offline');
    activeBots.delete(dash_id);
  });
}

function stopBot(dashId) {
  const entry = activeBots.get(dashId);
  if (entry) {
    try { entry.bot.quit(); } catch {}
    activeBots.delete(dashId);
  }
}

function startBehavior(dashId, bot, behavior) {
  const intervals = [];

  if (behavior === 'wander') {
    const iv = setInterval(() => {
      if (!bot.entity) return;
      const x = bot.entity.position.x + (Math.random() - 0.5) * 20;
      const z = bot.entity.position.z + (Math.random() - 0.5) * 20;
      try {
        const mcData = require('minecraft-data')(bot.version);
        const movements = new Movements(bot, mcData);
        bot.pathfinder.setMovements(movements);
        bot.pathfinder.setGoal(new goals.GoalXZ(Math.floor(x), Math.floor(z)));
      } catch {}
    }, 8000);
    intervals.push(iv);

  } else if (behavior === 'jump') {
    const iv = setInterval(() => {
      if (!bot.entity) return;
      bot.setControlState('jump', true);
      setTimeout(() => bot.setControlState('jump', false), 400);
      // Also move slightly
      const dirs = ['forward','back','left','right'];
      const dir = dirs[Math.floor(Math.random() * dirs.length)];
      bot.setControlState(dir, true);
      setTimeout(() => bot.setControlState(dir, false), 500 + Math.random() * 500);
    }, 3000 + Math.random() * 2000);
    intervals.push(iv);

  } else if (behavior === 'mine') {
    const iv = setInterval(() => {
      if (!bot.entity) return;
      const block = bot.findBlock({ matching: b => b && b.name !== 'air', maxDistance: 4 });
      if (block) {
        bot.dig(block).catch(() => {});
      }
    }, 4000);
    intervals.push(iv);

  } else {
    // idle — just send a chat message occasionally
    const iv = setInterval(() => {
      if (!bot.entity) return;
      // No chat spam, just stay alive
    }, 60000);
    intervals.push(iv);
  }

  // Store intervals so we can clear on stop
  const entry = activeBots.get(dashId);
  if (entry) entry.intervals = intervals;
}

// Poll Supabase every 3 seconds for commands
async function pollCommands() {
  const { data: bots } = await supabase
    .from('bots')
    .select('*')
    .not('command', 'is', null);

  if (!bots) return;

  for (const config of bots) {
    const { dash_id, command } = config;
    if (!command) continue;

    addLog(dash_id, `Command received: ${command}`);

    if (command === 'start') {
      startBot(config);
    } else if (command === 'stop') {
      stopBot(dash_id);
      setStatus(dash_id, 'offline');
    } else if (command === 'restart') {
      stopBot(dash_id);
      setTimeout(() => startBot(config), 1000);
    }

    // Clear command after processing
    await supabase.from('bots').update({ command: null }).eq('dash_id', dash_id);
  }
}

// Start all bots with status 'pending' on launch
async function initBots() {
  const { data: bots } = await supabase
    .from('bots')
    .select('*')
    .eq('status', 'pending');
  if (bots) {
    for (const config of bots) {
      startBot(config);
    }
  }
}

initBots();
setInterval(pollCommands, 3000);
console.log('FlowThingy Bot Manager started. Polling for commands...');
