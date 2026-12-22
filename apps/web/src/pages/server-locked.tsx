import { LockKeyhole } from 'lucide-react'
import { Card } from '../components/ui'

export function LockedDetail({ title, text }: { title: string; text: string }) {
  return <Card className="local-lock-card"><span><LockKeyhole size={20} /></span><h3>{title}</h3><p>{text}</p></Card>
}
