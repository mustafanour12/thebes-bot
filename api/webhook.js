import { webhookCallback } from "grammy";
import { bot } from "../bot.js";

export default webhookCallback(bot, "http");
