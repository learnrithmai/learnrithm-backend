import chalk from "chalk";

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';
type LogMessage = string | number | boolean | object | null | undefined;
type LogFunction = (title: string, msg?: LogMessage, ...args: unknown[]) => void;

interface Logger {
  error: LogFunction;
  warning: LogFunction;
  warn: LogFunction;
  success: LogFunction;
  info: LogFunction;
  debug: LogFunction;
  database: LogFunction;
  server: LogFunction;
  auth: LogFunction;
  // New professional logging methods
  startup: LogFunction;
  service: LogFunction;
  system: LogFunction;
  redis: LogFunction;
  webhook: LogFunction;
}

/**
 * Professional logging utility with consistent formatting and colors
 * Provides structured logging for different service categories
 */

const timestamp = () => chalk.gray(`[${new Date().toISOString().slice(11, 19)}]`);

const formatLogMessage = (level: LogLevel, category: string, title: string, msg?: LogMessage): string => {
  const time = timestamp();
  const levelBadge = getLevelBadge(level);
  const categoryBadge = chalk.cyan(`[${category.toUpperCase()}]`);

  if (msg !== undefined) {
    return `${time} ${levelBadge} ${categoryBadge} ${chalk.white(title)} ${formatMessage(msg)}`;
  } else {
    return `${time} ${levelBadge} ${categoryBadge} ${formatMessage(title)}`;
  }
};

const getLevelBadge = (level: LogLevel): string => {
  switch (level) {
    case 'ERROR': return chalk.bgRed.white.bold(' ERROR ');
    case 'WARN': return chalk.bgYellow.black.bold(' WARN  ');
    case 'INFO': return chalk.bgBlue.white.bold(' INFO  ');
    case 'SUCCESS': return chalk.bgGreen.white.bold(' SUCCESS ');
    case 'DEBUG': return chalk.bgMagenta.white.bold(' DEBUG ');
    default: return chalk.bgGray.white.bold(` ${level} `);
  }
};

const formatMessage = (msg: LogMessage): string => {
  if (typeof msg === 'string') {
    return msg;
  } else if (typeof msg === 'object' && msg !== null) {
    try {
      return JSON.stringify(msg, null, 2);
    } catch {
      return String(msg);
    }
  } else {
    return String(msg);
  }
};

/**
 * Logger object for console logging with different levels and colors.
 * @type {Logger}
 * @param {string} title - The title of the message.
 * @param {string} [msg] - The message to log.
 * @example
 * logger.error('Database Connection', 'Connection failed');
 * logger.success('Server Startup', 'Server listening on port 5000');
 * logger.info('Redis', 'Connection established');
 */

const logger: Logger = {
  error: (title, msg, ...args) => {
    const message = formatLogMessage('ERROR', 'SYSTEM', title, msg);
    console.error(message, ...args);
  },

  warning: (title, msg, ...args) => {
    const message = formatLogMessage('WARN', 'SYSTEM', title, msg);
    console.warn(message, ...args);
  },

  warn: (title, msg, ...args) => {
    const message = formatLogMessage('WARN', 'SYSTEM', title, msg);
    console.warn(message, ...args);
  },

  success: (title, msg, ...args) => {
    const message = formatLogMessage('SUCCESS', 'SYSTEM', title, msg);
    console.log(message, ...args);
  },

  info: (title, msg, ...args) => {
    const message = formatLogMessage('INFO', 'SYSTEM', title, msg);
    console.log(message, ...args);
  },

  debug: (title, msg, ...args) => {
    if (process.env.NODE_ENV === 'development') {
      const message = formatLogMessage('DEBUG', 'SYSTEM', title, msg);
      console.debug(message, ...args);
    }
  },

  database: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgCyan.white.bold(' DATABASE ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.magenta(formatMessage(msg))}` : `${time} ${badge} ${chalk.magenta(formatMessage(title))}`;
    console.log(message, ...args);
  },

  server: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgGreen.white.bold(' SERVER ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.cyan(formatMessage(msg))}` : `${time} ${badge} ${chalk.cyan(formatMessage(title))}`;
    console.log(message, ...args);
  },

  auth: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgYellow.black.bold(' AUTH ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.yellow(formatMessage(msg))}` : `${time} ${badge} ${chalk.yellow(formatMessage(title))}`;
    console.log(message, ...args);
  },

  startup: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgMagenta.white.bold(' STARTUP ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.magenta(formatMessage(msg))}` : `${time} ${badge} ${chalk.magenta(formatMessage(title))}`;
    console.log(message, ...args);
  },

  service: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgBlue.white.bold(' SERVICE ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.blue(formatMessage(msg))}` : `${time} ${badge} ${chalk.blue(formatMessage(title))}`;
    console.log(message, ...args);
  },

  system: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgWhite.black.bold(' SYSTEM ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.gray(formatMessage(msg))}` : `${time} ${badge} ${chalk.gray(formatMessage(title))}`;
    console.log(message, ...args);
  },

  redis: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgRed.white.bold(' REDIS ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.red(formatMessage(msg))}` : `${time} ${badge} ${chalk.red(formatMessage(title))}`;
    console.log(message, ...args);
  },

  webhook: (title, msg, ...args) => {
    const time = timestamp();
    const badge = chalk.bgCyan.black.bold(' WEBHOOK ');
    const message = msg !== undefined ? `${time} ${badge} ${chalk.white(title)} ${chalk.cyan(formatMessage(msg))}` : `${time} ${badge} ${chalk.cyan(formatMessage(title))}`;
    console.log(message, ...args);
  }
};

export default logger;
