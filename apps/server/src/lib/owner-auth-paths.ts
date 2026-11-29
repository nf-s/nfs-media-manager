export const allowedAuthPaths: ReadonlySet<string> = new Set([
  '/sign-in/email',
  '/sign-up/email', // Better Auth returns its explicit disabled-signup error.
  '/get-session',
  '/sign-out',
])
