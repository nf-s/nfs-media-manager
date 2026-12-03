import { loadWorkspaceEnv } from '@/lib/load-workspace-env'
import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

loadWorkspaceEnv()

export const env = createEnv({
  shared: {
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('development'),
  },
  server: {
    RUNTIME_KIND: z.enum(['node', 'cloudflare']).default('node'),
    CLOUDFLARE_AI_ACCOUNT_ID: z
      .string()
      .regex(/^[a-fA-F0-9]{32}$/)
      .optional(),
    CLOUDFLARE_AI_API_TOKEN: z.string().min(1).optional(),
    OWNER_EMAIL: z.email().optional(),
    OWNER_USER_ID: z.string().min(1).optional(),
    SCRAPING_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    APP_URL: z.url().default('http://localhost:3000'),
    AUTH_BASE_URL: z.url().optional(),
    INTERNAL_BACKEND_URL: z.url().optional(),
    DATABASE_URL: z
      .url()
      .refine(
        (value) =>
          ['postgres:', 'postgresql:'].includes(new URL(value).protocol),
        {
          message: 'DATABASE_URL must use postgres:// or postgresql://',
        },
      )
      .optional(),
    DATABASE_SSL: z.enum(['disable', 'verify']).optional(),
    DATABASE_SCHEMA: z.string().optional(),
    DATABASE_HOST: z.string().default('localhost'),
    DATABASE_PORT: z.coerce.number().default(5431),
    DATABASE_USER: z.string().default('admin'),
    DATABASE_PASSWORD: z.string().default('admin'),
    DATABASE_NAME: z.string().default('media-manager-dev'),
    TRUSTED_ORIGINS: z
      .string()
      .default('http://localhost:3000,http://localhost:4000')
      .transform((val) => val.split(',')),
    // Origins of device clients (such as an app web view) that may call
    // /api/v1/device/* across origins with a device key and no cookies.
    DEVICE_ALLOWED_ORIGINS: z
      .string()
      .default('')
      .transform((val) => (val === '' ? [] : val.split(',')))
      .pipe(
        z.array(
          z
            .string()
            .regex(
              /^[a-z][a-z0-9+.-]*:\/\/[^/\s?#,]+$/i,
              'DEVICE_ALLOWED_ORIGINS must list origins such as https://app.example, separated by commas without spaces',
            ),
        ),
      ),
    PORT: z.coerce.number().default(4000),
    BETTER_AUTH_SECRET: z
      .string()
      .min(32, 'BETTER_AUTH_SECRET must be at least 32 characters long'),
    MEDIA_ENCRYPTION_KEY: z
      .string()
      .min(32, 'MEDIA_ENCRYPTION_KEY must be at least 32 characters long'),
    MEDIA_PLUGIN_PATHS: z
      .string()
      .optional()
      .transform((value) =>
        value
          ? value
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean)
          : [],
      ),
    LEGACY_SERVER_DATA_DIR: z.string().default('apps/server/data'),
    SCAN_DIR: z.string().optional(),
    MUSICBRAINZ_CATALOGUE_DIRECTORY: z.string().min(1).optional(),
    MUSICBRAINZ_LOCAL_DATABASE_URL: z
      .url()
      .refine(
        (value) =>
          ['postgres:', 'postgresql:'].includes(new URL(value).protocol),
        {
          message:
            'MUSICBRAINZ_LOCAL_DATABASE_URL must use postgres:// or postgresql://',
        },
      )
      .optional(),
    // The MusicBrainz lookup service: its bearer token on both sides, and on
    // the hosted runtime an optional address used when no service binding is
    // configured, with the service token of the Access application before it.
    MUSICBRAINZ_LOOKUP_TOKEN: z.string().min(32).optional(),
    MUSICBRAINZ_LOOKUP_URL: z
      .url()
      .refine((value) => new URL(value).protocol === 'https:', {
        message: 'MUSICBRAINZ_LOOKUP_URL must use https://',
      })
      .optional(),
    MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID: z.string().min(1).optional(),
    MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET: z.string().min(1).optional(),
  },
  runtimeEnv: {
    RUNTIME_KIND: process.env.RUNTIME_KIND,
    CLOUDFLARE_AI_ACCOUNT_ID: process.env.CLOUDFLARE_AI_ACCOUNT_ID,
    CLOUDFLARE_AI_API_TOKEN: process.env.CLOUDFLARE_AI_API_TOKEN,
    OWNER_EMAIL: process.env.OWNER_EMAIL,
    OWNER_USER_ID: process.env.OWNER_USER_ID,
    SCRAPING_ENABLED: process.env.SCRAPING_ENABLED,
    APP_URL: process.env.APP_URL,
    AUTH_BASE_URL: process.env.AUTH_BASE_URL,
    INTERNAL_BACKEND_URL: process.env.INTERNAL_BACKEND_URL,
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_SSL: process.env.DATABASE_SSL,
    DATABASE_SCHEMA: process.env.DATABASE_SCHEMA,
    DATABASE_HOST: process.env.DATABASE_HOST,
    DATABASE_PORT: process.env.DATABASE_PORT,
    DATABASE_USER: process.env.DATABASE_USER,
    DATABASE_PASSWORD: process.env.DATABASE_PASSWORD,
    DATABASE_NAME: process.env.DATABASE_NAME,
    TRUSTED_ORIGINS: process.env.TRUSTED_ORIGINS,
    DEVICE_ALLOWED_ORIGINS: process.env.DEVICE_ALLOWED_ORIGINS,
    PORT: process.env.PORT,
    NODE_ENV: process.env.NODE_ENV,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    MEDIA_ENCRYPTION_KEY: process.env.MEDIA_ENCRYPTION_KEY,
    MEDIA_PLUGIN_PATHS: process.env.MEDIA_PLUGIN_PATHS,
    LEGACY_SERVER_DATA_DIR: process.env.LEGACY_SERVER_DATA_DIR,
    SCAN_DIR: process.env.SCAN_DIR,
    MUSICBRAINZ_CATALOGUE_DIRECTORY:
      process.env.MUSICBRAINZ_CATALOGUE_DIRECTORY,
    MUSICBRAINZ_LOCAL_DATABASE_URL: process.env.MUSICBRAINZ_LOCAL_DATABASE_URL,
    MUSICBRAINZ_LOOKUP_TOKEN: process.env.MUSICBRAINZ_LOOKUP_TOKEN,
    MUSICBRAINZ_LOOKUP_URL: process.env.MUSICBRAINZ_LOOKUP_URL,
    MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID:
      process.env.MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID,
    MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET:
      process.env.MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET,
  },
})
