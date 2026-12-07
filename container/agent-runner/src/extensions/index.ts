import { DISABLED_EXTENSIONS_ENV, parseDisabledExtensionsEnv } from '@shared/extension-features.js';
import { chronicleContainerExtension } from './chronicle/container-extension.js';
import type { ContainerExtension } from '../shared/container-extensions.js';
import { learningContainerExtension } from './learning/container-extension.js';
import { resumeContainerExtension } from './resume/container-extension.js';
import { retrospectiveContainerExtension } from './retrospective/container-extension.js';
import { schedulingContainerExtension } from './scheduling/container-extension.js';
import { soulContainerExtension } from './soul/container-extension.js';

export const FEATURE_CONTAINER_EXTENSIONS: readonly ContainerExtension[] = Object.freeze([
  schedulingContainerExtension,
  chronicleContainerExtension,
  retrospectiveContainerExtension,
  learningContainerExtension,
  resumeContainerExtension,
  soulContainerExtension,
]);

export function enabledFeatureContainerExtensions(env: NodeJS.ProcessEnv = process.env): readonly ContainerExtension[] {
  const disabled = parseDisabledExtensionsEnv(env[DISABLED_EXTENSIONS_ENV]);
  return Object.freeze(
    FEATURE_CONTAINER_EXTENSIONS.filter((extension) => extension.owner === null || !disabled.includes(extension.owner)),
  );
}

export const ENABLED_FEATURE_CONTAINER_EXTENSIONS = enabledFeatureContainerExtensions();
