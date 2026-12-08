CORE HUNTER v13 — PUBLIC MULTIPLAYER SERVER (RENDER)

This package contains the game and its WebSocket relay server. Deploying it as one Render Web Service gives both players one public URL. No Mac Node server or same-Wi-Fi requirement after deployment.

FILES TO PUT IN THE ROOT OF A GITHUB REPOSITORY:
- Core_Hunter_v13.html
- server.js
- package.json
- render.yaml

DEPLOY:
1. Extract this ZIP.
2. Create a GitHub repository (private is fine if connected to Render).
3. Upload all four files to the repository root and commit.
4. In Render, choose New > Blueprint, connect that GitHub repository, and deploy the Blueprint from render.yaml using the Free plan.
5. Wait until Render says the service is Live. Copy its public https://...onrender.com URL.
6. Both players open that same Render URL. The game will auto-detect /api/health and use the matching secure WebSocket /ws automatically. Host creates a room; friend joins its code.

The Render Free plan may sleep after 15 minutes idle; the first page load after sleep can take about a minute. Keep the Render service URL private to your players because anyone who knows it can open the game.
