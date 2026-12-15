# Putting UMaT Smart Attendance online from GitHub

## Why GitHub alone is not enough
GitHub Pages only serves static files (HTML/CSS/JS). It cannot run `server.js` or keep a SQLite database,
so the login, sessions and attendance would not work there. The usual setup is:

- **GitHub** stores your code.
- **A host** (Render below) runs the Node server from that repo. Because the server also serves `public/`,
  the host's link opens the app and its API together, and the database lives on the host's disk.

## 1. Push the project to GitHub
Create an empty repository on github.com (for example `umat-smart-attendance`), then in this folder:

    git init
    git add .
    git commit -m "UMaT Smart Attendance"
    git branch -M main
    git remote add origin https://github.com/YOUR-USERNAME/umat-smart-attendance.git
    git push -u origin main

`.gitignore` already keeps `.env`, `node_modules` and the `.db` files out of GitHub. Never commit a database,
because it holds password hashes and student records.

## 2. Deploy on Render
1. Sign in at render.com with your GitHub account.
2. New > **Blueprint**, pick your repository. Render reads `render.yaml`.
3. When asked for `ADMIN_PASSWORD`, type a strong password. This is the first admin login.
   (`JWT_SECRET` is generated for you.)
4. Wait for the deploy. Render gives you a link like `https://umat-smart-attendance.onrender.com`.
   That one link opens the web app, the API (`/api/...`) and uses the database on the disk.

Sign in on the **Admin** tab with `admin@umat.local` and the password you set.
Your local database is not uploaded, so the online system starts empty.
Add lecturers, courses and devices again.

Classroom devices (ESP32) must call the same https link, for example `https://umat-smart-attendance.onrender.com/api/...`.

## Free demo option (data can be wiped)
In `render.yaml` change `plan: starter` to `plan: free` and delete the whole `disk:` block and the `DB_PATH` entry.
It works for a demo, but free services have no persistent disk, so the database resets when the service
restarts or redeploys, and the service sleeps when idle, so the first visit can take a while to wake up.
Check Render's current plans for exact limits.

## Temporary link without a host: GitHub Codespaces
Open your repo, Code > Codespaces > Create. In its terminal run `npm install` then
`JWT_SECRET=anything ADMIN_PASSWORD=yourpass npm start`. In the **Ports** tab, right-click port 3000 and set
visibility to Public, then copy the link. It only works while the Codespace is running, so use it for demos only.

## Other hosts
The `Dockerfile` works on Fly.io, Railway and similar. Mount a volume at `/data` to keep the database.

## After deploying: point the reader at the hosted server
Open the hosted web app, go to **Devices**, use **New key** (or register a device) and download the generated
`config.h` with your https:// address filled in. Replace `firmware/esp32_firmware/config.h` and upload the sketch again.
