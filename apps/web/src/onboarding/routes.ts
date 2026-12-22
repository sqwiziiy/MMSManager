// Only fixed, read-only client routes may be selected by the orientation tour.
export const welcomeRoutes = (admin: boolean) => ['/', '/', '/servers', ...(admin ? ['/nodes', '/backups'] : []), '/settings']
