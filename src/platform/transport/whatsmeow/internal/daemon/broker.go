package daemon

import (
	"sync"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

type Broker struct {
	mu          sync.Mutex
	nextID      uint64
	subscribers map[uint64]chan rpc.Event
}

func NewBroker() *Broker {
	return &Broker{subscribers: map[uint64]chan rpc.Event{}}
}

func (b *Broker) Subscribe() (uint64, <-chan rpc.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextID++
	id := b.nextID
	ch := make(chan rpc.Event, 64)
	b.subscribers[id] = ch
	return id, ch
}

func (b *Broker) Unsubscribe(id uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	ch, ok := b.subscribers[id]
	if !ok {
		return
	}
	delete(b.subscribers, id)
	close(ch)
}

func (b *Broker) Publish(event rpc.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, ch := range b.subscribers {
		select {
		case ch <- event:
		default:
			delete(b.subscribers, id)
			close(ch)
		}
	}
}
