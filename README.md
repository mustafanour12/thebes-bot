# thebes-bot

A Telegram chatbot powered by the Gemini API to answer student questions and fetch subject links.

Live link: https://thebes-bot.vercel.app

## What it does

- Answers student questions in Telegram using Google Gemini.
- Replies with subject/material links from the project's link data when a subject is requested.
- Supports commands such as `/start` and `/help`.

## Tech stack

- JavaScript (Node.js)
- grammY for the Telegram bot
- Google GenAI (`@google/genai`) for Gemini responses
- dotenv for environment configuration
- Deployed on Vercel

## Run locally

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a `.env` file based on `.env.example` and set the required variables (names only):

   - `TELEGRAM_BOT_TOKEN`
   - `GEMINI_API_KEY`
   - `ADMIN_USER_ID` (optional)

3. Start the bot:

   ```bash
   npm start
   ```
