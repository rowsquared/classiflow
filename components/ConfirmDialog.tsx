'use client'

import Modal from '@/components/Modal'
import { buttonClass, dialogPanelClass } from '@/components/ui/styles'

type ConfirmDialogProps = {
  title: string
  text: string
  /** Label of the button that goes ahead, naming what it does. */
  action: string
  onConfirm: () => void
  onCancel: () => void
}

/** Asks before something that discards work or is hard to undo. Also opens above panels and other dialogs. */
export default function ConfirmDialog({ title, text, action, onConfirm, onCancel }: ConfirmDialogProps) {
  return (
    <Modal
      label={title}
      onClose={onCancel}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
    >
      <div className={`${dialogPanelClass} max-w-md space-y-4 p-6`}>
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="text-sm text-gray-700">{text}</p>
        <div className="flex justify-end gap-2">
          <button type="button" className={buttonClass('secondary')} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={buttonClass('primary')} onClick={onConfirm}>
            {action}
          </button>
        </div>
      </div>
    </Modal>
  )
}
