import log from "../utils/chalkLogger";
import { ENV } from "../validations/envSchema";

export const isProd = ENV.NODE_ENV === "production";
export const isDev = ENV.NODE_ENV === "development";

log.debug("the mode is in const.js", ENV.NODE_ENV as string);
