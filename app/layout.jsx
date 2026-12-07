import "./globals.css";

export const metadata = {
  title: "Diablo Finance: Personal Wealth & Expense Intelligence",
  description:
    "AI Financial Butler on Telegram & Web Dashboard powered by Gemini & Neon Postgres",
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("diablo_theme")==="light"?"light":"dark";var r=document.documentElement;r.dataset.theme=t;r.classList.toggle("dark",t==="dark");}catch(e){}})();`;

export default function RootLayout({ children }) {
  return (
    <html
      lang="id"
      suppressHydrationWarning
      className="dark"
    >
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap"
        />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="bg-[var(--bg-canvas)] text-[var(--color-text)] antialiased selection:bg-[#63A4DE]/30 selection:text-[var(--color-text)] min-h-screen">
        {children}
      </body>
    </html>
  );
}
