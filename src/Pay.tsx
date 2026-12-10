import { useState } from 'react'
import { useAuth } from './Auth'
import { PAY_URL, PRICE } from './format'
import { Sheet } from './Sheet'
import { useToast } from './Toast'

/** The shop's own payment code, as written on the payment page. */
export function usePayCode(): string {
  const { shops, shopId } = useAuth()
  return shops.find((s) => s.id === shopId)?.payCode ?? ''
}

/** How to pay: here is your code, open the payment page, type the code in. The code is what tells us which shop paid. */
export function PaySheet({ onClose }: { onClose: () => void }) {
  const code = usePayCode()
  const toast = useToast()
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      toast.show({ text: 'Code copied' })
    } catch {
      toast.show({ text: 'Could not copy. Please write the code down.' })
    }
  }
  return (
    <Sheet title={`Pay KES ${PRICE}`} onClose={onClose}>
      {code ? (
        <>
          <p className="hint spaced">Your shop’s payment code is:</p>
          <div className="pay-code" aria-label={`Your payment code is ${code.split('').join(' ')}`}>{code}</div>
          <button className="btn outline block" onClick={copy}>{copied ? 'Copied' : 'Copy the code'}</button>
          <ol className="pay-steps">
            <li>Tap <strong>Open the payment page</strong> below.</li>
            <li>Fill in your name, email and phone number.</li>
            <li>In the box that asks for the <strong>shop code</strong>, type <strong>{code}</strong>.</li>
            <li>Pay with M-Pesa or card. Your month is added within a minute.</li>
          </ol>
          <a className="btn amber block" href={PAY_URL} target="_blank" rel="noopener noreferrer">Open the payment page</a>
          <p className="hint block-hint">Always type the code. It is how we know which shop the money is for, even if you pay with a different phone or a card.</p>
        </>
      ) : (
        <p className="hint spaced">We could not load your payment code. Connect to the internet, close the app and open it again, then try once more.</p>
      )}
    </Sheet>
  )
}
