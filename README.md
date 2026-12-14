# TRADEX — Virtual Trading Game

A simple browser-based trading simulator. Players create an account, receive virtual money, and practise buying and selling fictional shares. No real money or broker is involved.

## Publish TRADEX online (one-time setup)

This project includes `render.yaml` for Render hosting. A public link cannot be created until the owner connects a hosting account and deploys the project.

1. Create a GitHub account and a new **private** repository named `tradex`.
2. Upload the contents of this folder to that repository (not the ZIP file itself).
3. In Render, choose **New → Blueprint**, connect GitHub, and select `tradex`.
4. Render reads `render.yaml`. When asked, enter a private `ADMIN_USERNAME` and strong `ADMIN_PASSWORD`.
5. Deploy. Render will provide a public `https://...onrender.com` link that anyone can open to register and play.

The Blueprint uses a persistent disk for the SQLite database. The paid Render Starter plan is specified because persistent disks are not available on the free web-service plan. Check Render's current pricing before deploying.

## Run locally

Requires Node.js 20+.

1. Open Terminal in this folder.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and change the admin password and session secret.
4. Run `npm start` and open `http://localhost:3000`.

## Important

This is a virtual-money practice game, not financial advice and not connected to real exchanges. Before a broad public launch, perform security testing, add CSRF protection, configure backups and review privacy/legal requirements. Never share the admin password.
