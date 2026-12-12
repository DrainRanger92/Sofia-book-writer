import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Vite только для UI мини-приложения. Сборка кладётся в `web/dist` — этот
 * каталог раздаёт общий HTTP-сервер (`TMA_STATIC_DIR`, по умолчанию
 * `./web/dist`), поэтому продовый режим не требует отдельного процесса.
 *
 * `npm run dev:web` поднимает dev-сервер Vite и проксирует `/api` на сервер
 * приложения, чтобы браузерная разработка шла с тем же origin и заголовками.
 * Адрес можно переопределить переменной окружения оболочки `VITE_API_ORIGIN`
 * (в `.env.example` она не нужна: сервер её не читает).
 */
const apiTarget = process.env.VITE_API_ORIGIN ?? "http://127.0.0.1:3000";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // UI импортирует из контрактов только типы (`import type`), чтобы
      // серверный код и `zod` не попадали в бандл.
      "@contracts": fileURLToPath(
        new URL("../src/api/contracts.ts", import.meta.url),
      ),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: false,
      },
    },
  },
});
