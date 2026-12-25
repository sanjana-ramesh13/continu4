import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// Two pages: the real client (index.html) and the GitHub Pages demo (demo.html).
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        demo: fileURLToPath(new URL('./demo.html', import.meta.url)),
      },
    },
  },
});
