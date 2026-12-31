import type { ReactNode } from 'react'

// The page is a client component, which cannot set the browser title.
export const metadata = { title: 'Change password' }

export default function Layout({ children }: { children: ReactNode }) {
  return children
}
