import { useState } from 'react'
import { useSimulatorStore } from '../../store/simulatorStore'
import { channelRenderers } from '../../channels/registry'
import { ChannelProvider } from '../../app/ChannelContext'
import { ConversationView } from './ConversationView'
import { Composer } from './Composer'
import { ListSheet } from './ListSheet'
import { BoardingPassPreviewModal } from './BoardingPassPreviewModal'
import { ExternalActionModal } from './ExternalActionModal'
import { WebSheet } from './WebSheet'
import { Toast } from './Toast'
import { LiveStateIndicator } from './LiveStateIndicator'
import { BusinessProfileView } from './BusinessProfileView'

export function PhoneScreen() {
  const flow = useSimulatorStore((s) => s.flow)
  const channel = useSimulatorStore((s) => s.channel)
  const configuredBrand = useSimulatorStore((s) => s.configuredBrand)
  const [profileOpen, setProfileOpen] = useState(false)
  const liveSessionActive = useSimulatorStore((s) => s.liveSessionActive)

  if (!flow) {
    return (
      <div className="flex-1 flex items-center justify-center text-[13px] text-slate-400 px-6 text-center">
        No scenario loaded. Use the Scenario panel to load or paste a flow.
      </div>
    )
  }

  const ChannelRenderer = channelRenderers[channel]

  return (
    <ChannelProvider channel={channel}>
        <ChannelRenderer brand={configuredBrand} onBrandClick={() => { if (!liveSessionActive) setProfileOpen(true) }}>
        <LiveStateIndicator />
        <ConversationView />
        <Composer />
        {!liveSessionActive && <ListSheet />}
        {!liveSessionActive && <BoardingPassPreviewModal />}
        {!liveSessionActive && <ExternalActionModal />}
        {!liveSessionActive && <WebSheet />}
        {!liveSessionActive && <Toast />}
        <BusinessProfileView
          brand={configuredBrand}
          channel={channel}
          open={profileOpen && !liveSessionActive}
          onClose={() => setProfileOpen(false)}
        />
      </ChannelRenderer>
    </ChannelProvider>
  )
}
