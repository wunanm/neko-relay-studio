import { Files } from 'lucide-react'
import { SpeakerAvatar } from '../components/NekoIcons'
import { avatar, type Channel, option, type Person } from './api'

export function ChannelArt({ channel: roomChannel, people }: { channel: Channel; people: Person[] }) {
  const group = roomChannel.members.length > 1
  return (
    <span className={`n-avatars${group ? ' n-many' : ''}`}>
      {roomChannel.members.length ? (
        roomChannel.members.slice(0, 4).map((member) => (
          <span key={member.id}>
            <SpeakerAvatar
              speaker={avatar(
                member.id,
                option(
                  people.find((person) => person.id === member.id),
                  member
                )
              )}
              size={group ? 18 : 38}
              interactive={false}
              ring={false}
            />
          </span>
        ))
      ) : (
        <Files size={19} />
      )}
    </span>
  )
}
