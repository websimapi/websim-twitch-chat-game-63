import { Player } from './player.js';
import { Map as GameMap } from './map.js';
import { startChoppingCycle } from './behaviors/chopping.js';
import { startGatheringCycle } from './behaviors/gathering.js';
import { AudioManager } from './audio-manager.js';
import { PLAYER_STATE } from './player-state.js';
import { Camera } from './game/camera.js';
import * as StorageManager from './storage-manager.js';
import { finishChopping } from './behaviors/chopping.js';
import { beginChopping, beginHarvestingBushes, beginHarvestingLogs } from './behaviors/index.js';
import { DEFAULT_GAME_SETTINGS } from './game-settings.js';
import { setEnergyCooldown } from './twitch.js';
import { ThreeRenderer } from './game/renderer.js';
import { updateActiveChopping } from './game/chopping-manager.js';
import { initRealtimeHost, sendLiveViewUpdate } from './game/realtime.js';
import { handlePlayerCommand as handlePlayerCommandImpl } from './game/commands.js';
import { TILE_TYPE } from './map-tile-types.js';
import { generateTerrain } from './game/world-generator.js';

export class Game {
    constructor(container, channel, worldName = 'default', hosts = [], settings = DEFAULT_GAME_SETTINGS) {
        // Container is the DIV, not canvas. Renderer creates canvas.
        this.container = container;
        this.channel = channel;
        this.worldName = worldName;
        this.hosts = new Set(hosts.map(h => h.toLowerCase()));
        this.settings = settings;
        
        // Ensure valid view mode for 3D migration
        if (this.settings.visuals.view_mode === '2d') {
            this.settings.visuals.view_mode = 'top-down'; 
        }

        console.log("Game started with hosts:", this.hosts);

        this.players = new Map();
        this.baseTileSize = 1; // In 3D, 1 tile = 1 unit
        this.map = new GameMap(this.baseTileSize); 
        this.camera = new Camera(this, this.map, this.players, this.settings);
        
        this.renderer = new ThreeRenderer(container); // Initialize Three.js renderer

        this.activeChoppingTargets = new Map();
        
        this.assets = {}; 
        this.generatedAssets = [];
        this.assetTypes = {}; // New: per-asset render types

        this.room = null;
        this.pendingLinks = new Map();
        this.linkedPlayers = new Map();
        this.liveViewUpdateTimer = 0;

        // NEW: middle-mouse drag state for camera orbit
        this.isMiddleDragging = false;
        this.lastDragX = 0;
        this.lastDragY = 0;

        // NEW: touch drag state for camera orbit (mobile)
        this.isTouchDragging = false;
        this.lastTouchX = 0;
        this.lastTouchY = 0;

        // NEW: pinch zoom state for touch (mobile)
        this.isPinching = false;
        this.initialPinchDistance = 0;
        this.initialZoom = this.camera.zoom;

        setEnergyCooldown(this.settings.energy.chat_cooldown_seconds);

        this.resize();
        window.addEventListener('resize', () => this.resize());
        window.addEventListener('keydown', (e) => this.handleKeyPress(e));
        
        this.container.addEventListener('wheel', (e) => {
            e.preventDefault();
            this.camera.handleWheel(e.deltaY);
        }, { passive: false });

        // Middle mouse drag handlers for camera orbit (yaw + pitch)
        this.container.addEventListener('mousedown', (e) => {
            if (e.button === 1) { // middle mouse
                e.preventDefault();
                this.isMiddleDragging = true;
                this.lastDragX = e.clientX;
                this.lastDragY = e.clientY;
            }
        });

        window.addEventListener('mouseup', (e) => {
            if (e.button === 1) {
                this.isMiddleDragging = false;
            }
        });

        window.addEventListener('mousemove', (e) => {
            if (!this.isMiddleDragging) return;
            const dxPixels = e.clientX - this.lastDragX;
            const dyPixels = e.clientY - this.lastDragY;
            this.lastDragX = e.clientX;
            this.lastDragY = e.clientY;

            // Rotate camera based on horizontal (yaw) and vertical (pitch) drag
            this.camera.rotate(dxPixels, dyPixels);
        });

        // NEW: touch drag handlers for camera orbit (mobile)
        this.container.addEventListener('touchstart', (e) => {
            if (e.touches.length === 1) {
                const touch = e.touches[0];
                this.isTouchDragging = true;
                this.lastTouchX = touch.clientX;
                this.lastTouchY = touch.clientY;
                this.isPinching = false; // reset pinch state if any
                e.preventDefault();
            } else if (e.touches.length === 2) {
                // Start pinch zoom
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                this.initialPinchDistance = Math.hypot(dx, dy) || 1;
                this.initialZoom = this.camera.zoom;
                this.isPinching = true;
                this.isTouchDragging = false; // disable rotate while pinching
                e.preventDefault();
            }
        }, { passive: false });

        this.container.addEventListener('touchmove', (e) => {
            if (this.isPinching && e.touches.length === 2) {
                const dx = e.touches[0].clientX - e.touches[1].clientX;
                const dy = e.touches[0].clientY - e.touches[1].clientY;
                const currentDistance = Math.hypot(dx, dy) || 1;
                const scale = currentDistance / this.initialPinchDistance;

                // Inverse scale for zoom (pinch in to zoom in)
                const targetZoom = this.initialZoom / scale;
                this.camera.zoom = Math.max(this.camera.minZoom, Math.min(this.camera.maxZoom, targetZoom));
                e.preventDefault();
                return;
            }

            if (!this.isTouchDragging || e.touches.length !== 1) return;
            const touch = e.touches[0];
            const dxPixels = touch.clientX - this.lastTouchX;
            const dyPixels = touch.clientY - this.lastTouchY;
            this.lastTouchX = touch.clientX;
            this.lastTouchY = touch.clientY;
            this.camera.rotate(dxPixels, dyPixels);
            e.preventDefault();
        }, { passive: false });

        this.container.addEventListener('touchend', (e) => {
            if (e.touches.length === 0) {
                this.isTouchDragging = false;
                this.isPinching = false;
            }
        });

        this.container.addEventListener('touchcancel', () => {
            this.isTouchDragging = false;
            this.isPinching = false;
        });

        this.saveInterval = setInterval(async () => {
            await StorageManager.saveGameState(
                this.channel,
                this.worldName,
                this.players,
                this.map,
                this.assets,
                this.generatedAssets,
                this.assetTypes
            );
        }, 5000);
    }

    async init() {
        await initRealtimeHost(this);
        await StorageManager.init(this.channel, this.worldName);
        const gameState = await StorageManager.loadGameState(this.channel, this.worldName);

        this.assets = gameState.assets || {};
        this.generatedAssets = gameState.assetsGenerated || [];
        this.assetTypes = gameState.assetTypes || {};

        if (gameState.map && gameState.map.grid && gameState.map.grid.length > 0) {
            this.map.grid = gameState.map.grid;
            this.map.treeRespawns = gameState.map.treeRespawns || [];
            this.map.height = this.map.grid.length;
            this.map.width = this.map.grid[0].length;

            if (gameState.map.heightGrid && gameState.map.heightGrid.length > 0) {
                this.map.heightGrid = gameState.map.heightGrid;
            } else {
                this.map.heightGrid = Array(this.map.height).fill(0).map(() => Array(this.map.width).fill(0));
            }
        } else {
            // New world: generate base map and apply terrain settings for height map
            this.map.generateMap();
            const terrainSettings = this.settings.terrain || DEFAULT_GAME_SETTINGS.terrain;
            generateTerrain(this.map, terrainSettings);
        }

        let hasTree = false;
        let hasFlowers = false;
        for (let j = 0; j < this.map.height; j++) {
            const row = this.map.grid[j];
            if (!row) continue;
            for (let i = 0; i < this.map.width; i++) {
                const t = row[i];
                if (t === TILE_TYPE.TREE) hasTree = true;
                if (t === TILE_TYPE.FLOWER_PATCH) hasFlowers = true;
                if (hasTree && hasFlowers) break;
            }
            if (hasTree && hasFlowers) break;
        }
        if (!hasTree) this.map.regenerateTrees();
        if (!hasFlowers) this.map.regenerateFlowers();

        if (gameState.players) {
            for (const id in gameState.players) {
                const state = gameState.players[id];
                if (state && state.id && state.username) {
                    const player = new Player(state.id, state.username, state.color, this.settings);
                    player.loadState(state);
                    this.players.set(id, player);
                }
            }
        }
        
        for (const player of this.players.values()) {
            player.validateState(this.map, this);
        }

        this.resize();
    }

    resize() {
        this.renderer.resize(this); // Pass game reference for camera updates
        this.map.setViewport(window.innerWidth, window.innerHeight);
    }

    handleKeyPress(e) {
        if (e.code === 'Space') {
            e.preventDefault();
            this.camera.switchToNextPlayerFocus();
        }
    }

    handlePlayerCommand(userId, command, args) {
        handlePlayerCommandImpl(this, userId, command, args);
    }

    addOrUpdatePlayer(chatter) {
        if (!chatter || !chatter.id) return;
        let player = this.players.get(chatter.id);
        const wasPoweredBefore = player ? player.isPowered() : false;

        if (!player) {
            player = new Player(chatter.id, chatter.username, chatter.color, this.settings);
            this.players.set(chatter.id, player);
            player.setInitialPosition(this.map);
            console.log(`Player ${chatter.username} joined.`);
            if (!this.camera.focusedPlayerId) {
                this.camera.setFocus(chatter.id);
            }
        } else {
             player.username = chatter.username;
             player.color = chatter.color;
        }

        player.addEnergy();
        console.log(`Player ${player.username} gained energy.`);

        if (!wasPoweredBefore && player.isPowered()) {
            this.camera.setFocus(player.id);
        }
    }

    start() {
        this.init().then(() => {
            this.map.loadAssets(this.assets).then(() => {
                this.lastTime = performance.now();
                this.gameLoop();
            });
        });
    }

    gameLoop(currentTime = performance.now()) {
        const deltaTime = (currentTime - this.lastTime) / 1000;
        this.lastTime = currentTime;

        this.update(deltaTime);
        this.render();

        requestAnimationFrame((time) => this.gameLoop(time));
    }

    update(deltaTime) {
        this.camera.update(deltaTime);
        // Keep audio listener at the camera focus so proximity audio works correctly
        AudioManager.setListenerPosition(this.camera.x, this.camera.y, this.baseTileSize);
        updateActiveChopping(this, deltaTime);

        this.map.update(this.players);

        this.liveViewUpdateTimer += deltaTime;
        const shouldSendUpdate = this.liveViewUpdateTimer > (1 / 15);

        for (const player of this.players.values()) {
            player.update(deltaTime, this.map, this.players, this);
            if (this.linkedPlayers.has(player.id) && shouldSendUpdate) {
                sendLiveViewUpdate(this, player);
            }
        }

        if (shouldSendUpdate) {
            this.liveViewUpdateTimer = 0;
        }
    }
    
    render() {
        this.renderer.render(this);
    }
}