import React, { useState } from 'react';
import { ArrowLeft, Ban, BookUser, CheckCircle2, Edit3, Plus, Send, ShieldCheck, Trash2, User, X } from 'lucide-react';
import { SavedContact } from '../types';

interface SavedContactsTabProps {
  contacts: SavedContact[];
  onSaveOrRename: (upiId: string, customNickname: string, legalName: string) => void;
  onDelete: (upiId: string) => void;
  onToggleBlock?: (upiId: string, blocked: boolean) => void;
  onQuickPayPrompt: (contact: SavedContact) => void;
  onClose: () => void;
}

export const SavedContactsTab: React.FC<SavedContactsTabProps> = ({
  contacts,
  onSaveOrRename,
  onDelete,
  onToggleBlock,
  onQuickPayPrompt,
  onClose,
}) => {
  const [editingUpi, setEditingUpi] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');

  const [newUpiId, setNewUpiId] = useState('');
  const [newNickname, setNewNickname] = useState('');
  const [newLegalName, setNewLegalName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const handleEditSave = (contact: SavedContact) => {
    const trimmed = editValue.trim();
    if (trimmed.length < 2) return;
    onSaveOrRename(contact.upiId, trimmed, contact.legalName);
    setEditingUpi(null);
    setEditValue('');
  };

  const handleAddContact = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUpiId.includes('@') || newNickname.trim().length < 2) {
      setFormError('Enter a valid UPI ID (example@okaxis) and a nickname (at least 2 letters).');
      return;
    }
    setFormError(null);
    onSaveOrRename(
      newUpiId.trim().toLowerCase(),
      newNickname.trim(),
      newLegalName.trim() || newNickname.trim()
    );
    setNewUpiId('');
    setNewNickname('');
    setNewLegalName('');
  };

  return (
    <section
      aria-labelledby="contacts-heading"
      style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}
    >
      {/* Universal Close / Back to Home Bar */}
      <div className="subview-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <BookUser size={24} color="#00BAF2" aria-hidden="true" />
          <div>
            <div style={{ fontWeight: 900, fontSize: '1.1rem', color: '#FFFFFF' }}>
              Saved Contacts &bull; Apni Dukaan
            </div>
            <div style={{ fontSize: '0.8rem', color: '#94A3B8' }}>
              Say &quot;Change Ramesh to Priya&quot; or &quot;Close contacts&quot;
            </div>
          </div>
        </div>
        <button
          type="button"
          className="btn-close-universal"
          onClick={onClose}
          aria-label="Close Saved Contacts and return to Home"
        >
          <X size={20} aria-hidden="true" />
          <ArrowLeft size={18} aria-hidden="true" />
          Close
        </button>
      </div>

      {/* Header Info Card */}
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h2
              id="contacts-heading"
              style={{
                margin: 0,
                color: '#FFFFFF',
                fontSize: '1.25rem',
                fontWeight: 900,
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <BookUser size={24} color="#00BAF2" aria-hidden="true" />
              Apni Dukaan • Saved Contacts ({contacts.length})
            </h2>
            <p style={{ margin: '6px 0 0', fontSize: '0.85rem', color: '#94A3B8' }}>
              Assign familiar spoken nicknames to confusing merchant legal names. Next time you scan their QR code, ChaiPe greets you hands-free with their nickname!
            </p>
          </div>
        </div>

        {contacts.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '24px 10px', color: '#94A3B8' }}>
            <User size={36} style={{ margin: '0 auto 10px', opacity: 0.5 }} />
            <div>No saved contacts yet. Pay a QR code or add a contact below.</div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px' }}>
            {contacts.map((contact) => {
              const isEditing = editingUpi === contact.upiId;
              const initial = contact.customNickname.charAt(0).toUpperCase();

              return (
                <div key={contact.upiId} className="list-item" style={{ alignItems: 'center' }}>
                  {/* Contact Avatar */}
                  <div
                    style={{
                      width: '46px',
                      height: '46px',
                      borderRadius: '50%',
                      background: 'linear-gradient(135deg, #002970 0%, #00BAF2 100%)',
                      border: '2px solid rgba(0, 186, 242, 0.4)',
                      color: '#FFFFFF',
                      fontSize: '1.2rem',
                      fontWeight: 800,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      boxShadow: '0 2px 8px rgba(0, 186, 242, 0.25)',
                    }}
                    aria-hidden="true"
                  >
                    {initial}
                  </div>

                  {/* Contact Information */}
                  <div style={{ flex: '1 1 200px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '1.05rem', fontWeight: 800, color: '#FFFFFF' }}>
                        {contact.customNickname}
                      </span>
                      {contact.blocked ? (
                        <span
                          role="status"
                          style={{
                            fontSize: '0.72rem',
                            fontWeight: 800,
                            letterSpacing: '0.04em',
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: 'rgba(239, 68, 68, 0.22)',
                            border: '1px solid #EF4444',
                            color: '#FCA5A5',
                          }}
                        >
                          BLOCKED
                        </span>
                      ) : (
                        <CheckCircle2 size={14} color="#00BA74" />
                      )}
                    </div>
                    <div style={{ fontSize: '0.82rem', color: '#94A3B8' }}>
                      Legal: {contact.legalName}
                    </div>
                    <div className="mono" style={{ fontSize: '0.78rem', color: '#64748B' }}>
                      {contact.upiId}
                      {contact.phoneNumber ? ` • ••••${contact.phoneNumber.slice(-4)}` : ''}
                    </div>
                    <div style={{ fontSize: '0.75rem', color: '#00BAF2', marginTop: '3px' }}>
                      Last paid: ₹{contact.lastPaidAmount} &bull; {contact.paymentCount} payments
                    </div>
                  </div>

                  {/* Actions / Edit form */}
                  {isEditing ? (
                    <div className="input-row" style={{ flex: '1 1 240px', gap: '6px' }}>
                      <input
                        id={`edit-${contact.upiId}`}
                        type="text"
                        className="text-input"
                        style={{ padding: '8px 12px', fontSize: '0.88rem' }}
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        placeholder="Enter nickname"
                        aria-label={`New nickname for ${contact.legalName}`}
                      />
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ padding: '8px 14px', fontSize: '0.82rem' }}
                        onClick={() => handleEditSave(contact)}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ padding: '8px 12px', fontSize: '0.82rem' }}
                        onClick={() => setEditingUpi(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{
                          padding: '8px 14px',
                          fontSize: '0.84rem',
                          borderRadius: '8px',
                        }}
                        onClick={() => onQuickPayPrompt(contact)}
                        title={`Pay ${contact.customNickname}`}
                      >
                        <Send size={15} aria-hidden="true" />
                        Pay
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{
                          padding: '8px 14px',
                          fontSize: '0.84rem',
                          borderRadius: '8px',
                          background: 'rgba(255, 255, 255, 0.08)',
                        }}
                        aria-label={`Edit name for ${contact.customNickname}`}
                        onClick={() => {
                          setEditingUpi(contact.upiId);
                          setEditValue(contact.customNickname);
                        }}
                        title={`Edit Name for ${contact.customNickname}`}
                      >
                        <Edit3 size={15} aria-hidden="true" />
                        Edit Name
                      </button>
                      {onToggleBlock && (
                        <button
                          type="button"
                          className={contact.blocked ? 'btn' : 'btn btn-danger'}
                          style={{
                            padding: '8px 12px',
                            fontSize: '0.84rem',
                            borderRadius: '8px',
                          }}
                          aria-label={`${contact.blocked ? 'Unblock' : 'Block'} ${contact.customNickname}`}
                          onClick={() => onToggleBlock(contact.upiId, !contact.blocked)}
                        >
                          {contact.blocked ? (
                            <ShieldCheck size={15} aria-hidden="true" />
                          ) : (
                            <Ban size={15} aria-hidden="true" />
                          )}
                          {contact.blocked ? 'Unblock' : 'Block'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{
                          padding: '8px 10px',
                          fontSize: '0.84rem',
                          borderRadius: '8px',
                        }}
                        aria-label={`Delete ${contact.customNickname}`}
                        onClick={() => onDelete(contact.upiId)}
                        title={`Delete ${contact.customNickname}`}
                      >
                        <Trash2 size={15} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add New Contact Form Card */}
      <form className="card" onSubmit={handleAddContact}>
        <h3
          style={{
            margin: 0,
            color: '#FFFFFF',
            fontSize: '1rem',
            fontWeight: 800,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <Plus size={18} color="#00BAF2" aria-hidden="true" />
          Add Trusted Contact / Merchant
        </h3>
        <div className="controls-grid" style={{ marginTop: '12px' }}>
          <div>
            <label htmlFor="new-contact-nickname">Spoken Nickname</label>
            <input
              id="new-contact-nickname"
              type="text"
              className="text-input"
              style={{ width: '100%', marginTop: '6px' }}
              placeholder="e.g. Chai Tapri, Ramesh, Sharma Groceries"
              value={newNickname}
              onChange={(e) => setNewNickname(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="new-contact-upi">UPI ID</label>
            <input
              id="new-contact-upi"
              type="text"
              className="text-input"
              style={{ width: '100%', marginTop: '6px' }}
              placeholder="e.g. chaitapri@paytm"
              value={newUpiId}
              onChange={(e) => setNewUpiId(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="new-contact-legal">Legal Shop Name (Optional)</label>
            <input
              id="new-contact-legal"
              type="text"
              className="text-input"
              style={{ width: '100%', marginTop: '6px' }}
              placeholder="e.g. M/S OM SAI ENTERPRISES"
              value={newLegalName}
              onChange={(e) => setNewLegalName(e.target.value)}
            />
          </div>
        </div>
        {formError && (
          <p role="alert" style={{ margin: '8px 0 0', color: '#FF5C5C', fontWeight: 700, fontSize: '0.85rem' }}>
            {formError}
          </p>
        )}
        <div style={{ marginTop: '14px' }}>
          <button type="submit" className="btn btn-primary">
            <Plus size={18} aria-hidden="true" />
            Save Contact Nickname
          </button>
        </div>
      </form>
    </section>
  );
};
