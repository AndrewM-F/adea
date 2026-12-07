/*
 * The Add machine sheet: the shared add-machine picker (add-machine-picker.tsx) in a side sheet,
 * its title and Back in the sheet's header. Onboarding draws the same picker inline.
 */
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'

import { AddMachinePicker, type AddMachinePickerProps } from './add-machine-picker'

export type AddMachineSheetProps = Omit<AddMachinePickerProps, 'frame'> & {
  onClose: () => void
}

export function AddMachineSheet(props: AddMachineSheetProps) {
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <SheetContent side="end" class="w-120" closeLabel="Close add machine">
        <AddMachinePicker
          {...props}
          frame={(parts) => (
            <>
              <SheetHeader>
                <span class="flex items-center gap-2">
                  {parts.back}
                  <SheetTitle>{parts.title()}</SheetTitle>
                </span>
              </SheetHeader>
              <SheetBody>{parts.body}</SheetBody>
            </>
          )}
        />
      </SheetContent>
    </Sheet>
  )
}
