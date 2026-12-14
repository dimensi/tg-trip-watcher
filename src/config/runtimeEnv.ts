import dotenv from 'dotenv';
import { configureRuntimeLogLevel } from '../logging/logger';

export const loadRuntimeEnv = (): void => {
  dotenv.config();
  configureRuntimeLogLevel();
};
